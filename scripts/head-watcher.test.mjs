// Source pins for the outside-HEAD-move refresh and its History neighbors:
// - workingtree.ts's headMoveAftermathKeys holds exactly the HEAD-dependent
//   families a commit's aftermath refreshes, minus the four StatusLogSync
//   handles itself, and commitAftermathKeys composes the two into the same set;
// - StatusLogSync re-reads that set plus the rewrite-status prefix on an
//   observed move, through the preMoveStale predicate, and the rewrite-status
//   key has one builder;
// - reset to upstream's carries-every-local-commit predicate is spelled only in
//   branches.ts, and its two refusals match across the Pull and branch menus;
// - Undo prunes a selection naming the undone commit through the non-bumping
//   clearSelectedCommit, and both routes that write a commit's message into
//   the commit box ask replacesMessageConfirm between the message read and the
//   write;
// - the frontend's UNDO_SHALLOW_BOUNDARY, UNDO_MID_PICK, UNDO_MID_MERGE and
//   UNDO_DETACHED_ROOT are byte-for-byte the backend's.
// Every check reads its source whole and fails closed on anything it can't
// find; each also runs against an in-memory mutated copy, so a green suite
// proves the pin bites. Runs in CI's installless guards job: Node built-ins only.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { maskNonCode } from "./lib/ts-mask.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");

const WORKINGTREE = "src/lib/git/queries/workingtree.ts";
const CORE = "src/lib/git/queries/core.ts";
const PANEL = "src/features/history/HistoryPanel.tsx";
const AMEND = "src/features/history/useAmendCommit.ts";
const UI_STORE = "src/lib/stores/ui.ts";
const COMMIT_RS = "src-tauri/src/git/commit.rs";
const BRANCHES = "src/lib/git/queries/branches.ts";
const SYNC = "src/features/repository/SyncControls.tsx";
const SWITCHER = "src/features/repository/BranchSwitcher.tsx";
const COMMIT_OPS = "src/lib/git/queries/commit-ops.ts";
const DETAIL = "src/features/history/CommitDetailView.tsx";

/** The HEAD-move set: every family a commit's aftermath refreshes except the
 *  four StatusLogSync already refreshes on a move. */
const HEAD_SET = [
  "commits",
  "branches",
  "log-search",
  "recent-commits",
  "commit-authors",
  "branch-stats",
  "stats",
  "divergence",
  "compare",
  "file-log",
  "blame",
  "file-b64/HEAD",
  "conflict-file",
  "merge-preview",
  "conflict-preview",
  "local-pr-merge-states",
  "oplog-check",
  "insights/contributors",
  "insights/commit-activity",
  "insights/code-frequency",
  "insights/punch-card",
];
const HANDLED = ["log", "unpushed-count", "unpushed-messages", "op-state"];

/** The text from `open` (a `{` or `[` index) through its matching close,
 *  skipping strings, template literals and comments. Throws when unbalanced. */
function balanced(src, open) {
  const pair = { "{": "}", "[": "]" }[src[open]];
  if (!pair) throw new Error(`no opening bracket at ${open}`);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2) + 1;
      if (i <= 0) break;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      i = j;
      continue;
    }
    if (c === src[open]) depth++;
    else if (c === pair && --depth === 0) return src.slice(open, i + 1);
  }
  throw new Error(`unbalanced ${src[open]} from ${open}`);
}

/** The balanced block whose opening `bracket` first follows `anchor` (and,
 *  when given, `lead` after it: a signature's `) {` past its own braces). */
function blockAfter(src, anchor, bracket = "{", lead = "") {
  const at = src.indexOf(anchor);
  if (at < 0) throw new Error(`anchor not found: ${anchor}`);
  const from = lead ? src.indexOf(lead, at + anchor.length) : at;
  if (from < 0) throw new Error(`no ${lead} after: ${anchor}`);
  const open = src.indexOf(bracket, from + (lead ? 0 : anchor.length));
  if (open < 0) throw new Error(`no ${bracket} after: ${anchor}`);
  return { at, open, text: balanced(src, open) };
}

/** Top-level comma-separated entries of a `[ … ]` literal. */
function entries(list) {
  const inner = list.slice(1, -1);
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "[" || c === "(" || c === "{") depth++;
    else if (c === "]" || c === ")" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(inner.slice(start).trim());
  return out.filter((e) => e !== "");
}

/** repoKeys builders that are a bare `["repo", repo, "<family>"]`. */
function repoKeyBuilders(core) {
  const { text } = blockAfter(core, "export const repoKeys =");
  const builders = new Map();
  const re =
    /(\w+):\s*\(repo: string\)\s*=>\s*\[\s*"repo",\s*repo,\s*"([^"]+)"\s*\]\s*as const/g;
  for (const m of text.matchAll(re)) builders.set(m[1], m[2]);
  if (builders.size === 0) throw new Error("no repoKeys builders read");
  return builders;
}

/** Each entry as its family ("insights/contributors"), or a spread marker.
 *  `arg` is the repo identifier the list's key builders are called with. */
function families(list, builders, arg = "repo") {
  return entries(list).map((e) => {
    const builder = e.match(new RegExp(`^repoKeys\\.(\\w+)\\(${arg}\\)$`));
    if (builder) {
      const family = builders.get(builder[1]);
      if (!family) throw new Error(`unknown repoKeys builder: ${e}`);
      return family;
    }
    if (new RegExp(`^\\.\\.\\.headMoveAftermathKeys\\(${arg}\\)$`).test(e))
      return "...head-set";
    const literal = e.match(
      new RegExp(`^\\[\\s*"repo",\\s*${arg},((?:\\s*"[^"]+"\\s*,?)+)\\s*\\]$`),
    );
    if (literal)
      return [...literal[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).join("/");
    throw new Error(`unreadable key entry: ${e}`);
  });
}

function checkWorkingtree(wt, core) {
  const builders = repoKeyBuilders(core);
  const head = families(
    blockAfter(
      wt,
      "export const headMoveAftermathKeys = (repo: string) =>",
      "[",
    ).text,
    builders,
  );
  const commit = families(
    blockAfter(wt, "const commitAftermathKeys = (repo: string) =>", "[").text,
    builders,
  );
  const problems = [];
  if (new Set(head).size !== head.length)
    problems.push("headMoveAftermathKeys lists a family twice");
  if (
    head.length !== HEAD_SET.length ||
    [...head].sort().join() !== [...HEAD_SET].sort().join()
  )
    problems.push(`headMoveAftermathKeys is [${head}], not the HEAD-move set`);
  const own = commit.filter((f) => f !== "...head-set");
  if (commit.length - own.length !== 1)
    problems.push("commitAftermathKeys must spread headMoveAftermathKeys once");
  if ([...own].sort().join() !== [...HANDLED].sort().join())
    problems.push(`commitAftermathKeys adds [${own}], not the four handled`);
  if (!/invalidateAfter:\s*commitAftermathKeys\(repo\)/.test(wt))
    problems.push("useCommit no longer invalidates commitAftermathKeys");
  return problems;
}

function checkStatusLogSync(panel, core) {
  const builders = repoKeyBuilders(core);
  const problems = [];
  if (
    !/import\s*\{[^}]*\bheadMoveAftermathKeys\b[^}]*\}\s*from\s*"@\/lib\/git\/queries";/.test(
      panel,
    )
  )
    problems.push("HistoryPanel doesn't import headMoveAftermathKeys");
  const body = blockAfter(
    panel,
    "export function StatusLogSync(",
    "{",
    ") {",
  ).text;
  const capture = body.indexOf("const prevStatusAt = lastStatusAt.current;");
  const advance = body.indexOf("lastStatusAt.current = statusAt;");
  if (capture < 0 || advance < 0 || advance < capture)
    problems.push("prevStatusAt isn't captured before lastStatusAt advances");
  const at = body.indexOf('actions.has("refresh-head-set")');
  if (at < 0)
    return [...problems, "no refresh-head-set block in StatusLogSync"];
  const block = balanced(body, body.indexOf("{", at));
  const watched = families(
    blockAfter(block, "for (const key of", "[").text,
    builders,
    "repoPath",
  );
  if ([...watched].sort().join() !== "...head-set,rewrite-status")
    problems.push(
      `refresh-head-set re-reads [${watched}], not the HEAD-move set + rewrite-status`,
    );
  if (
    !/invalidateQueries\(\{\s*queryKey: key,\s*predicate: \(q\) =>\s*preMoveStale\(\{[^}]*prevStatusAt,?\s*\}\)/.test(
      block,
    )
  )
    problems.push("refresh-head-set block doesn't gate on preMoveStale");
  return problems;
}

function checkUndoLast(panel) {
  const problems = [];
  const body = blockAfter(panel, "async function undoLast()").text;
  const guard = "if (useUiStore.getState().repoPath === repoPath)";
  const live = body.indexOf(guard);
  if (live < 0) return [...problems, "undoLast has no live-repo guard"];
  // Every post-undo selection write sits inside the live-repo guard: the panel
  // survives a repo switch, so one outside it would prune the next repo's.
  const guarded = balanced(body, body.indexOf("{", live));
  const prune =
    /if \(\s*useUiStore\.getState\(\)\.selectedCommitHash === lastCommit\.hash\s*\)\s*\{\s*clearSelectedCommit\(\);\s*\}/;
  if (!prune.test(body))
    problems.push(
      "undoLast doesn't clearSelectedCommit under the selectedCommitHash guard",
    );
  else if (!prune.test(guarded))
    problems.push("the selection prune sits outside the live-repo guard");
  const picksPrune = "prunePicks(";
  const all = body.split(picksPrune).length - 1;
  const inside = guarded.split(picksPrune).length - 1;
  if (all === 0) problems.push(`undoLast never prunes through ${picksPrune}`);
  else if (all !== inside)
    problems.push(
      `undoLast's ${picksPrune} prune sits outside the live-repo guard`,
    );
  if (/\bpickCommits\(/.test(body.replace(/\/\/[^\n]*/g, "")))
    problems.push("undoLast deselects through the bumping pickCommits");
  const detailsAt = body.indexOf("gitCommitDetails(");
  const ask = body.search(/ask\(\s*replacesMessageConfirm\(\s*"undo",/);
  const write = body.indexOf("undoCommit.mutateAsync(");
  if (ask < 0)
    problems.push('undoLast never asks replacesMessageConfirm("undo")');
  else if (!(detailsAt >= 0 && detailsAt < ask && ask < write))
    problems.push("undoLast's prompt isn't between the message read and undo");
  return problems;
}

function checkAmend(amend) {
  const problems = [];
  const body = blockAfter(
    amend,
    "export function useAmendCommit(",
    "{",
    ") {",
  ).text;
  const detailsAt = body.indexOf("gitCommitDetails(");
  const ask = body.search(/ask\(\s*replacesMessageConfirm\(\s*"amend",/);
  const write = body.indexOf("landAmend(hash");
  if (ask < 0)
    problems.push('useAmendCommit never asks replacesMessageConfirm("amend")');
  else if (!(detailsAt >= 0 && detailsAt < ask && ask < write))
    problems.push(
      "useAmendCommit's prompt isn't between the read and landAmend",
    );
  return problems;
}

function checkClearSelectedCommit(ui) {
  const setters = [
    ...ui.matchAll(/clearSelectedCommit:\s*\(\)\s*=>\s*set\(\(s\) => \(\{/g),
  ];
  if (setters.length !== 1)
    return ["ui.ts doesn't define clearSelectedCommit once"];
  const open = setters[0].index + setters[0][0].length - 1;
  const written = balanced(ui, open);
  if (!ui.startsWith(")),", open + written.length))
    return ["clearSelectedCommit does more than one set"];
  const fields = entries(written).map((e) => e.replace(/\s+/g, " "));
  // The commit reveal marker belongs to the selection, so the prune drops it too,
  // and of the picks it drops the cleared commit alone. The picks' own fields come
  // last, since the one left of several overrides the null.
  const expected = [
    "selectedCommitHash: null",
    "pendingCommitReveal: null",
    "...picksPrunedTo( s, s.commitPicks && picksWithout(s.commitPicks, (h) => h === s.selectedCommitHash), )",
  ];
  const problems =
    fields.join("\n") === expected.join("\n")
      ? []
      : [`clearSelectedCommit writes [${fields}], not the selection's prune`];
  const helper = blockAfter(ui, "function picksPrunedTo(", "{", "> {").text;
  const returns = [...helper.matchAll(/return \{/g)].map((m) =>
    entries(balanced(helper, m.index + m[0].length - 1)).join(", "),
  );
  const patches = [
    "commitPicks: left",
    "commitPicks: kept",
    "commitPicks: kept, selectedCommitHash: lastOne, pendingCommitReveal: null",
  ];
  if (
    !helper.includes(
      "const kept = { ...left, anchor: left.anchor ?? lastOne };",
    )
  )
    problems.push("picksPrunedTo keeps other picks than the ones left");
  if (
    returns.join("\n") !== patches.join("\n") ||
    helper.match(/\breturn\b/g)?.length !== patches.length
  )
    problems.push(`picksPrunedTo returns [${returns.join(" | ")}]`);
  return problems;
}

/** The one string constant `src` declares after `lead`. Fails on a backslash:
 *  the match reads raw source, so an escaped quote would cut the value short. */
function constant(src, lead) {
  const found = [...src.matchAll(new RegExp(`${lead}\\s*"([^"]*)";`, "g"))];
  if (found.length !== 1)
    throw new Error(`expected one ${lead} declaration, found ${found.length}`);
  if (found[0][1].includes("\\"))
    throw new Error(
      `${lead} holds a backslash: escape sequences aren't parsed`,
    );
  return found[0][1];
}

/** The undo refusals the panel spells itself, each KEEP IN STEP with commit.rs. */
const UNDO_TWINS = [
  "UNDO_SHALLOW_BOUNDARY",
  "UNDO_MID_PICK",
  "UNDO_MID_MERGE",
  "UNDO_DETACHED_ROOT",
  "UNDO_UNRESOLVED",
  "UNDO_ALREADY_PUSHED",
  "UNDO_PUSHED_UNCHECKED",
];

function checkUndoTwin(rust, panel, name) {
  const backend = constant(rust, `const ${name}: &str =`);
  const frontend = constant(panel, `const ${name} =`);
  if (backend === "") return [`the Rust ${name} is empty`];
  return Buffer.from(backend, "utf8").equals(Buffer.from(frontend, "utf8"))
    ? []
    : [`TS ${JSON.stringify(frontend)} != Rust ${JSON.stringify(backend)}`];
}

/** branchRewriteStatusOptions keys through the shared builder the watcher uses,
 *  which must resolve to the rewrite-status family. */
function checkRewriteStatusKey(branches, core) {
  if (repoKeyBuilders(core).get("rewriteStatus") !== "rewrite-status")
    return ["repoKeys.rewriteStatus is not the rewrite-status family"];
  const factory = blockAfter(
    branches,
    "export function branchRewriteStatusOptions(",
    "{",
    ") {",
  ).text;
  return /queryKey:\s*\[\.\.\.repoKeys\.rewriteStatus\(repo\),\s*branch\]/.test(
    factory,
  )
    ? []
    : ["branchRewriteStatusOptions doesn't key on repoKeys.rewriteStatus"];
}

/** useCommitRecordsParent keys through the shared builder, which yields the
 *  contract's `["repo", repo, "records-parent", hash]`. */
function checkRecordsParentKey(core, commitOps) {
  const problems = [];
  if (
    !/recordsParent:\s*\(repo: string, hash: string\)\s*=>\s*\[\s*"repo",\s*repo,\s*"records-parent",\s*hash\s*\]\s*as const/.test(
      blockAfter(core, "export const repoKeys =").text,
    )
  )
    problems.push("repoKeys.recordsParent isn't the records-parent key");
  const hook = blockAfter(
    commitOps,
    "export function useCommitRecordsParent(",
    "{",
    ") {",
  ).text;
  if (!/queryKey:\s*repoKeys\.recordsParent\(repo, hash\)/.test(hook))
    problems.push(
      "useCommitRecordsParent doesn't key on repoKeys.recordsParent",
    );
  if (commitOps.includes('"records-parent"'))
    problems.push("commit-ops.ts hand-spells the records-parent key");
  return problems;
}

/** The commit detail ⋯ menu's Amend row: a log that failed with nothing
 *  loaded says so, ahead of the refreshing arms, never "refreshing". */
function checkDetailAmendArms(detail) {
  const at = detail.indexOf("Amend commit…");
  if (at < 0) return ["CommitDetailView has no Amend row"];
  const row = detail.slice(at, detail.indexOf("</DropdownMenuItem>", at));
  return /if\s*\(\s*isHead\s*\)\s*return null;\s*if\s*\(\s*log\.data === undefined\s*&&\s*refreshFailed\(log\)\s*\)\s*return AMEND_HOLD_HINT\["log-unread"\];\s*if\s*\(\s*logTop === undefined\s*\|\|/.test(
    row,
  )
    ? []
    : ["the Amend row doesn't name a failed log read ahead of refreshing"];
}

/** Every .ts/.tsx under src/, by repo-relative path. */
function srcFiles() {
  const out = new Map();
  for (const rel of readdirSync(join(REPO_ROOT, "src"), { recursive: true })) {
    const path = `src/${String(rel).replaceAll("\\", "/")}`;
    if (/\.tsx?$/.test(path)) out.set(path, read(path));
  }
  if (out.size === 0) throw new Error("no src files read");
  return out;
}

const TRUE_VERDICT = String.raw`(?:remoteRewritten\s*===\s*true|true\s*===\s*[\w$?.]*remoteRewritten)`;
const NONE_LOCAL = String.raw`(?:localOnly\s*===\s*0|0\s*===\s*[\w$?.]*localOnly)`;
/** Both clauses of the pair in one expression, in either order and either
 *  operand order; comments and string text are masked out first. */
const PAIR = new RegExp(
  `${TRUE_VERDICT}[^;{}]{0,300}?${NONE_LOCAL}|${NONE_LOCAL}[^;{}]{0,300}?${TRUE_VERDICT}`,
  "g",
);

/** The carries-every-local-commit pair (reflog verdict + no unique local
 *  commit) is spelled only in branches.ts's carriesAllLocalCommits. */
function checkPredicateSpelledOnce(sources) {
  const problems = [];
  let home = 0;
  for (const [path, src] of sources) {
    const code = maskNonCode(src, path.endsWith(".tsx"));
    const hits = [...code.matchAll(PAIR)].length;
    if (path === BRANCHES) home = hits;
    else if (hits > 0) problems.push(`${path} re-spells the predicate`);
  }
  if (home !== 1)
    problems.push(`branches.ts spells it ${home} times, not once`);
  return problems;
}

/** Each reset-to-upstream refusal and the arguments each surface must toast it
 *  with: the upstream's name and the branch's, never one for the other. */
const RESET_NOTICES = {
  UPSTREAM_MOVED_NOTICE: { sync: "upstream", switcher: "base" },
  LOCAL_MOVED_NOTICE: { sync: "branch", switcher: "branch.name" },
  UNCONFIRMED_NOTICE: {
    sync: "upstream, branch",
    switcher: "base, branch.name",
  },
};

/** The reset-to-upstream refusals: each surface's twin matches the other's
 *  sentence and parameters but for the menu it names, and each surface toasts
 *  it at least once and only ever with the right arguments. */
function checkResetTwins(sync, switcher) {
  const notice = (src, name) => {
    const found = [
      ...src.matchAll(
        new RegExp(`const ${name} = \\(([^)]*)\\) =>\\s*\`([^\`]*)\`;`, "g"),
      ),
    ];
    if (found.length !== 1) throw new Error(`expected one ${name}`);
    return { params: found[0][1], text: found[0][2] };
  };
  const problems = [];
  for (const [name, args] of Object.entries(RESET_NOTICES)) {
    const pull = notice(sync, name);
    const branch = notice(switcher, name);
    if (pull.params !== branch.params)
      problems.push(`${name} twins take different parameters`);
    if (
      !pull.text.includes("the Pull menu") ||
      !branch.text.includes("the branch menu")
    )
      problems.push(`${name} names the wrong menu`);
    else if (
      pull.text.replace("the Pull menu", "the branch menu") !== branch.text
    )
      problems.push(`${name} twins drifted: ${pull.text} / ${branch.text}`);
    for (const [file, src, arg] of [
      [SYNC, sync, args.sync],
      [SWITCHER, switcher, args.switcher],
    ]) {
      const calls = src.split(`toast.info(${name}(`).length - 1;
      const right = src.split(`toast.info(${name}(${arg}));`).length - 1;
      if (calls === 0 || calls !== right)
        problems.push(`${file} must toast ${name} only as ${name}(${arg})`);
    }
  }
  return problems;
}

/** The confirm-time arms of a doResetToUpstream body, in order: an unmeasured
 *  upstream tip (the unconfirmed verdict), a moved upstream tip, then (only
 *  when the read no longer proves every commit carried) a measured local move
 *  or else the unconfirmed verdict, then the promotion re-check, then the reset
 *  itself. */
function checkResetArms(src, file, lead) {
  const body = blockAfter(
    src,
    "async function doResetToUpstream(",
    "{",
    lead,
  ).text;
  const problems = [];
  const nullArm = body.search(
    /if \(fresh\.upstreamTip === null\) \{\s*toast\.info\(UNCONFIRMED_NOTICE\(/,
  );
  if (nullArm < 0)
    problems.push(`${file}: an unmeasured upstream tip isn't unconfirmed`);
  if (
    !/if \(fresh\.upstreamTip !== tip\) \{\s*toast\.info\(UPSTREAM_MOVED_NOTICE\(/.test(
      body,
    )
  )
    problems.push(`${file}: the upstream arm isn't gated on the upstream tip`);
  if (
    !/if \(!carriesAllLocalCommits\(fresh\)\) \{\s*if \(fresh\.localTip !== null && fresh\.localTip !== localTip\) \{\s*toast\.info\(LOCAL_MOVED_NOTICE\([^)]*\)\);\s*\} else \{\s*toast\.info\(UNCONFIRMED_NOTICE\(/.test(
      body,
    )
  )
    problems.push(
      `${file}: the local arm isn't a measured local move under a failed verdict`,
    );
  const at = (needle) => body.indexOf(needle);
  const order = [
    nullArm,
    at("toast.info(UPSTREAM_MOVED_NOTICE("),
    at("toast.info(LOCAL_MOVED_NOTICE("),
    body.lastIndexOf("toast.info(UNCONFIRMED_NOTICE("),
    body.lastIndexOf("promotionBlocksCheckout(repoPath)"),
    at("hardReset.mutateAsync("),
  ];
  if (
    order.some((i) => i < 0) ||
    order.some((i, n) => n > 0 && i <= order[n - 1])
  )
    problems.push(
      `${file}: arms out of order (unmeasured, upstream, local, unconfirmed, promotion, reset): ${order}`,
    );
  // The hard reset pins the upstream tip it confirmed, so a fetch landing after
  // the re-read refuses in the backend instead of reporting a stale success. Read
  // over masked code: the pin is exactly `expectedUpstream: tip`, the object's
  // last top-level entry, in an object with no spread and no computed key, so
  // nothing after it can override it.
  const code = maskNonCode(body, false);
  const reset = code.indexOf("hardReset.mutateAsync({");
  const object = reset < 0 ? "" : balanced(code, code.indexOf("{", reset));
  if (
    reset < 0 ||
    /\.\.\.|\[/.test(object) ||
    !/^expectedUpstream:\s*tip$/.test(lastEntry(object))
  )
    problems.push(`${file}: the hard reset doesn't pin expectedUpstream: tip`);
  return problems;
}

/** The last top-level entry of an object literal's masked text, trimmed. */
function lastEntry(object) {
  const entries = [""];
  let depth = 0;
  for (const ch of object.replace(/^\{/, "").replace(/\}$/, "")) {
    if (ch === "{" || ch === "(") depth++;
    else if (ch === "}" || ch === ")") depth--;
    if (ch === "," && depth === 0) entries.push("");
    else entries[entries.length - 1] += ch;
  }
  return (
    entries
      .map((entry) => entry.trim())
      .filter(Boolean)
      .at(-1) ?? ""
  );
}

/** `src` with `snippet` (present exactly once) replaced, for a control. */
function mutate(src, snippet, replacement = "") {
  const parts = src.split(snippet);
  assert.equal(parts.length, 2, `control premise: one ${snippet}`);
  return parts.join(replacement);
}

/** `src` without the `if (anchor) { … }` block. */
function withoutBlock(src, anchor) {
  const at = src.indexOf(`if (${anchor})`);
  assert.ok(at >= 0, `control premise: ${anchor} present`);
  const block = balanced(src, src.indexOf("{", at));
  return src.slice(0, at) + src.slice(src.indexOf(block, at) + block.length);
}

/** {@link mutate} confined to the `if (anchor) { … }` block. */
function mutateInBlock(src, anchor, snippet, replacement) {
  const at = src.indexOf(`if (${anchor})`);
  assert.ok(at >= 0, `control premise: ${anchor} present`);
  const block = balanced(src, src.indexOf("{", at));
  const start = src.indexOf(block, at);
  return (
    src.slice(0, start) +
    mutate(block, snippet, replacement) +
    src.slice(start + block.length)
  );
}

test("headMoveAftermathKeys is the HEAD-move set; the commit set composes it", () => {
  const wt = read(WORKINGTREE);
  const core = read(CORE);
  assert.deepEqual(checkWorkingtree(wt, core), []);
  assert.notDeepEqual(
    checkWorkingtree(mutate(wt, '["repo", repo, "blame"],'), core),
    [],
    "control: a family dropped from the HEAD-move set",
  );
  assert.notDeepEqual(
    checkWorkingtree(mutate(wt, "repoKeys.unpushedMessages(repo),"), core),
    [],
    "control: a handled family dropped from the commit set",
  );
});

test("StatusLogSync re-reads the HEAD-move set through preMoveStale", () => {
  const panel = read(PANEL);
  const core = read(CORE);
  assert.deepEqual(checkStatusLogSync(panel, core), []);
  assert.notDeepEqual(
    checkStatusLogSync(
      withoutBlock(panel, 'actions.has("refresh-head-set")'),
      core,
    ),
    [],
    "control: the refresh-head-set block removed",
  );
  assert.notDeepEqual(
    checkStatusLogSync(
      mutateInBlock(
        panel,
        'actions.has("refresh-head-set")',
        "predicate: (q) =>",
        "_: (q) =>",
      ),
      core,
    ),
    [],
    "control: the predicate dropped",
  );
  assert.notDeepEqual(
    checkStatusLogSync(
      mutateInBlock(
        panel,
        'actions.has("refresh-head-set")',
        "repoKeys.rewriteStatus(repoPath),",
        "repoKeys.log(repoPath),",
      ),
      core,
    ),
    [],
    "control: the rewrite-status family swapped out",
  );
  assert.notDeepEqual(
    checkStatusLogSync(mutate(panel, "prevStatusAt,", "prevStatusAt: 0,"), core),
    [],
    "control: the head-set predicate fed another time",
  );
  assert.notDeepEqual(
    checkStatusLogSync(
      mutate(
        panel,
        "...headMoveAftermathKeys(repoPath),",
        "...headMoveAftermathKeys(repoPath), repoKeys.log(repoPath),",
      ),
      core,
    ),
    [],
    "control: a family added to the head set",
  );
});

const REFS_STAMP = "src/lib/git/queries/refs-stamp.ts";
const REF_SET =
  '[repoKeys.branches(repoPath),repoKeys.rewriteStatus(repoPath),remoteBranchesOptions(repoPath).queryKey,repoKeys.unpushedCount(repoPath),["repo",repoPath,"compare"],["repo",repoPath,"divergence"],["repo",repoPath,"merge-preview"],["repo",repoPath,"local-pr-merge-states"],]';
/** The on-remote verdict's invalidation: keyed under its sha, so it filters. */
const ON_REMOTE =
  'voidqueryClient.invalidateQueries({queryKey:["repo",repoPath,"commit"],predicate:(q)=>q.queryKey[4]==="on-remote"&&refStale(q),});';
const flat = (s) => s.replace(/\s+/g, "");

/** {@link mutate} confined to StatusLogSync's source. */
function mutateInSync(panel, snippet, replacement) {
  const at = panel.indexOf("export function StatusLogSync(");
  const end = panel.indexOf("function undoMidOpOf(", at);
  assert.ok(at >= 0 && end > at, "control premise: StatusLogSync located");
  return (
    panel.slice(0, at) +
    mutate(panel.slice(at, end), snippet, replacement) +
    panel.slice(end)
  );
}

/** The refs-stamp and status-content arms of StatusLogSync; empty = pinned. */
function checkRefSync(panel, stamp) {
  const problems = [];
  const body = blockAfter(
    panel,
    "export function StatusLogSync(",
    "{",
    ") {",
  ).text;
  if (!body.includes("useRefsStamp(repoPath)"))
    problems.push("StatusLogSync doesn't observe useRefsStamp(repoPath)");
  const order = [
    "refresh-side-keys",
    "refresh-head-set",
    "refresh-ref-set",
    "refresh-op-state",
    "refresh-count",
  ].map((a) => body.indexOf(`actions.has("${a}")`));
  if (order.some((i, n) => i < 0 || (n > 0 && i <= order[n - 1])))
    problems.push(`handler arms out of order: ${order}`);
  const refAt = body.indexOf('actions.has("refresh-ref-set")');
  if (refAt >= 0) {
    const block = balanced(body, body.indexOf("{", refAt));
    const list = block.includes("for (const key of")
      ? flat(blockAfter(block, "for (const key of", "[").text)
      : "(no key list)";
    if (list !== REF_SET)
      problems.push(`refresh-ref-set re-reads ${list}, not ${REF_SET}`);
    // The cutoff is the stamp reading that SAW the move, so a read refreshed
    // between the two stamp readings is re-read too.
    if (
      !/const refStale = \(q: Query\) =>\s*preMoveStale\(\{[^}]*prevStatusAt: stampAt,?\s*\}\);/.test(
        block,
      ) ||
      !/invalidateQueries\(\{\s*queryKey: key,\s*predicate: refStale,?\s*\}\)/.test(
        block,
      )
    )
      problems.push("refresh-ref-set doesn't gate on preMoveStale fed stampAt");
    if (!flat(block).includes(ON_REMOTE))
      problems.push("refresh-ref-set doesn't re-read the on-remote verdicts");
  }
  const opAt = body.indexOf('actions.has("refresh-op-state")');
  if (opAt >= 0) {
    const block = balanced(body, body.indexOf("{", opAt))
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .join("\n");
    if (
      flat(block) !==
      "{voidqueryClient.invalidateQueries({queryKey:repoKeys.opState(repoPath),});}"
    )
      problems.push(
        "refresh-op-state must invalidate repoKeys.opState with no predicate or cancelRefetch",
      );
  }
  if (
    !flat(body).includes(
      "},[headOid,log.dataUpdatedAt,status.dataUpdatedAt,stamp.dataUpdatedAt]);",
    )
  )
    problems.push(
      "the sync effect's deps aren't [headOid, log, status, stamp dataUpdatedAt]",
    );
  const opts = flat(stamp);
  for (const need of [
    "...repoStatusPoll,",
    'networkMode:"always"asconst,',
    "retry:falseasconst,",
  ]) {
    if (!opts.includes(need)) problems.push(`${REFS_STAMP} lacks ${need}`);
  }
  return problems;
}

test("StatusLogSync follows the refs stamp and status's content", () => {
  const panel = read(PANEL);
  const stamp = read(REFS_STAMP);
  assert.deepEqual(checkRefSync(panel, stamp), []);
  for (const [label, src] of [
    [
      "the stamp observer removed",
      mutate(panel, "useRefsStamp(repoPath)", "useRefsStamp(otherPath)"),
    ],
    [
      "the ref set fed a fixed time",
      mutate(panel, "prevStatusAt: stampAt,", "prevStatusAt: 0,"),
    ],
    [
      "a ref-set family dropped",
      mutate(panel, "remoteBranchesOptions(repoPath).queryKey,"),
    ],
    [
      "the merge-preview family dropped",
      mutate(panel, '["repo", repoPath, "merge-preview"],'),
    ],
    [
      "the on-remote verdicts dropped",
      mutate(panel, 'q.queryKey[4] === "on-remote" && refStale(q)', "false"),
    ],
    [
      "the on-remote verdicts re-read while fetching",
      mutate(panel, 'q.queryKey[4] === "on-remote" && refStale(q)', 'q.queryKey[4] === "on-remote"'),
    ],
    [
      "the compare prefix misspelled",
      mutate(panel, '["repo", repoPath, "compare"],', '["repo", repoPath, "comparisons"],'),
    ],
    [
      "the ref set fed the status time",
      mutate(panel, "prevStatusAt: stampAt,", "prevStatusAt,"),
    ],
    [
      "op state gated on preMoveStale",
      mutateInSync(
        panel,
        "queryKey: repoKeys.opState(repoPath),",
        "queryKey: repoKeys.opState(repoPath), predicate: () => true,",
      ),
    ],
    [
      "op state joins the in-flight read",
      mutateInSync(
        panel,
        "queryKey: repoKeys.opState(repoPath),",
        "queryKey: repoKeys.opState(repoPath), cancelRefetch: false,",
      ),
    ],
    [
      "the stamp dropped from the deps",
      mutate(panel, "status.dataUpdatedAt, stamp.dataUpdatedAt]", "status.dataUpdatedAt]"),
    ],
    [
      "the ref set moved after op state",
      mutate(
        mutate(panel, 'actions.has("refresh-ref-set")', 'actions.has("ref-set-moved")'),
        'actions.has("refresh-count")',
        'actions.has("refresh-ref-set")',
      ),
    ],
  ]) {
    assert.notDeepEqual(checkRefSync(src, stamp), [], `control: ${label}`);
  }
  for (const [label, snippet] of [
    ["the status poll dropped", "...repoStatusPoll,"],
    ["networkMode dropped", 'networkMode: "always" as const,'],
    ["retry left on", "retry: false as const,"],
  ]) {
    assert.notDeepEqual(
      checkRefSync(panel, mutate(stamp, snippet)),
      [],
      `control: ${label}`,
    );
  }
});

test("the records-parent key has one builder", () => {
  const core = read(CORE);
  const commitOps = read(COMMIT_OPS);
  assert.deepEqual(checkRecordsParentKey(core, commitOps), []);
  assert.notDeepEqual(
    checkRecordsParentKey(
      core,
      mutate(
        commitOps,
        "queryKey: repoKeys.recordsParent(repo, hash),",
        'queryKey: ["repo", repo, "records-parent", hash] as const,',
      ),
    ),
    [],
    "control: the hook hand-builds its key",
  );
});

test("the detail Amend row names a failed log read", () => {
  const detail = read(DETAIL);
  assert.deepEqual(checkDetailAmendArms(detail), []);
  assert.notDeepEqual(
    checkDetailAmendArms(
      mutate(detail, "if (log.data === undefined && refreshFailed(log))", ""),
    ),
    [],
    "control: the failed-log arm removed",
  );
});

test("the rewrite-status family has one key builder", () => {
  const core = read(CORE);
  const branches = read(BRANCHES);
  assert.deepEqual(checkRewriteStatusKey(branches, core), []);
  assert.notDeepEqual(
    checkRewriteStatusKey(
      mutate(
        branches,
        "[...repoKeys.rewriteStatus(repo), branch]",
        '["repo", repo, "rewrite-status", branch]',
      ),
      core,
    ),
    [],
    "control: the factory hand-builds its key",
  );
});

test("reset to upstream's predicate and refusals stay single-sourced", () => {
  const sync = read(SYNC);
  const switcher = read(SWITCHER);
  const sources = srcFiles();
  assert.deepEqual(checkPredicateSpelledOnce(sources), []);
  assert.deepEqual(checkResetTwins(sync, switcher), []);
  const inlined = new Map(sources);
  inlined.set(
    SYNC,
    `${sync}\nconst x = d?.remoteRewritten === true && d.localOnly === 0;\n`,
  );
  assert.notDeepEqual(
    checkPredicateSpelledOnce(inlined),
    [],
    "control: the predicate re-spelled inline",
  );
  assert.notDeepEqual(
    checkResetTwins(
      sync,
      mutate(
        switcher,
        "changed since you opened this",
        "moved since you opened this",
      ),
    ),
    [],
    "control: the local-moved twin drifts",
  );
  assert.notDeepEqual(
    checkResetTwins(
      mutate(
        sync,
        "${upstream} moved since you opened this,",
        "${upstream} moved,",
      ),
      switcher,
    ),
    [],
    "control: the upstream-moved twin drifts",
  );
  assert.notDeepEqual(
    checkResetTwins(
      mutate(sync, "Reopen the Pull menu to check again.", "Reopen it."),
      switcher,
    ),
    [],
    "control: the unconfirmed twin drifts",
  );
  assert.notDeepEqual(
    checkResetTwins(
      mutate(
        sync,
        "toast.info(LOCAL_MOVED_NOTICE(branch));",
        "toast.info(LOCAL_MOVED_NOTICE(upstream));",
      ),
      switcher,
    ),
    [],
    "control: the local-moved notice toasted with the upstream's name",
  );
  assert.notDeepEqual(
    checkResetTwins(
      sync,
      switcher.replaceAll(
        "toast.info(UNCONFIRMED_NOTICE(base, branch.name));",
        "toast.info(UNCONFIRMED_NOTICE(branch.name, base));",
      ),
    ),
    [],
    "control: the unconfirmed notice's arguments swapped",
  );
  const reversed = new Map(sources);
  reversed.set(
    SYNC,
    `${sync}\nconst y = 0 === d.localOnly && d?.remoteRewritten === true;\n`,
  );
  assert.notDeepEqual(
    checkPredicateSpelledOnce(reversed),
    [],
    "control: the predicate re-spelled with its clauses reversed",
  );
});

test("reset to upstream's confirm-time arms keep their order", () => {
  const sync = read(SYNC);
  const switcher = read(SWITCHER);
  assert.deepEqual(checkResetArms(sync, SYNC, ") {"), []);
  assert.deepEqual(checkResetArms(switcher, SWITCHER, ") {"), []);
  // The else arm's unconfirmed toast is the last one; the null arm's is first.
  const local = "toast.info(LOCAL_MOVED_NOTICE(branch.name));";
  const unconfirmed = "toast.info(UNCONFIRMED_NOTICE(base, branch.name));";
  const li = switcher.indexOf(local);
  const ui = switcher.lastIndexOf(unconfirmed);
  assert.ok(li >= 0 && ui > li, "control premise: local before unconfirmed");
  const swapped =
    switcher.slice(0, li) +
    unconfirmed +
    switcher.slice(li + local.length, ui) +
    local +
    switcher.slice(ui + unconfirmed.length);
  assert.notDeepEqual(
    checkResetArms(swapped, SWITCHER, ") {"),
    [],
    "control: the local and unconfirmed arms swapped",
  );
  for (const [src, file] of [
    [sync, SYNC],
    [switcher, SWITCHER],
  ]) {
    assert.notDeepEqual(
      checkResetArms(
        withoutBlock(src, "fresh.upstreamTip === null"),
        file,
        ") {",
      ),
      [],
      `control: ${file}'s unmeasured-upstream arm removed`,
    );
  }
  assert.notDeepEqual(
    checkResetArms(
      mutate(
        sync,
        "if (fresh.localTip !== null && fresh.localTip !== localTip) {",
        "if (fresh.localTip !== localTip) {",
      ),
      SYNC,
      ") {",
    ),
    [],
    "control: the local arm claims a move from an unmeasured tip",
  );
  assert.notDeepEqual(
    checkResetArms(
      mutate(
        sync,
        "if (fresh.upstreamTip !== tip) {",
        "if (!carriesAllLocalCommits(fresh) && fresh.upstreamTip !== tip) {",
      ),
      SYNC,
      ") {",
    ),
    [],
    "control: the upstream arm's gate drifts",
  );
  const marker = "// A promote can start during the re-read.";
  const at = switcher.indexOf(marker);
  assert.ok(at >= 0, "control premise: the promotion re-check is present");
  const recheck = switcher.indexOf(
    "if (promotionBlocksCheckout(repoPath))",
    at,
  );
  const block = balanced(switcher, switcher.indexOf("{", recheck));
  const noRecheck =
    switcher.slice(0, at) +
    switcher.slice(switcher.indexOf(block, recheck) + block.length);
  assert.notDeepEqual(
    checkResetArms(noRecheck, SWITCHER, ") {"),
    [],
    "control: the branch menu's promotion re-check removed",
  );
  const pinMissing = (problems) =>
    problems.some((p) => p.includes("doesn't pin expectedUpstream: tip"));
  for (const [src, file] of [
    [sync, SYNC],
    [switcher, SWITCHER],
  ]) {
    assert.ok(
      pinMissing(
        checkResetArms(mutate(src, "expectedUpstream: tip,"), file, ") {"),
      ),
      `control: ${file}'s hard reset drops its upstream pin`,
    );
    for (const [pin, what] of [
      ["// expectedUpstream: tip,\n", "comments its upstream pin out"],
      ["expectedUpstream: tip.slice(0, 8),", "pins a part of the tip"],
      ["expectedUpstream: tip, ...options,", "spreads after its pin"],
      [
        "expectedUpstream: tip, expectedUpstream: undefined,",
        "repeats the key after its pin",
      ],
      [
        'expectedUpstream: tip, "expectedUpstream": undefined,',
        "repeats the key quoted after its pin",
      ],
      [
        "expectedUpstream: tip, [k]: undefined,",
        "computes a key after its pin",
      ],
      ["extra: { expectedUpstream: tip },", "pins only in a nested object"],
    ]) {
      assert.ok(
        pinMissing(
          checkResetArms(
            mutate(src, "expectedUpstream: tip,", pin),
            file,
            ") {",
          ),
        ),
        `control: ${file}'s hard reset ${what}`,
      );
    }
  }
});

test("undo prunes the undone commit's selection without bumping", () => {
  const panel = read(PANEL);
  const ui = read(UI_STORE);
  assert.deepEqual(checkUndoLast(panel), []);
  assert.deepEqual(checkClearSelectedCommit(ui), []);
  assert.notDeepEqual(
    checkUndoLast(mutate(panel, "clearSelectedCommit();")),
    [],
    "control: the clearSelectedCommit call removed",
  );
  assert.ok(
    checkUndoLast(
      mutate(
        panel,
        "clearSelectedCommit();",
        "clearSelectedCommit(); pickCommits(top, picks);",
      ),
    ).includes("undoLast deselects through the bumping pickCommits"),
    "control: a user pick in the undo",
  );
  // Cut the picks' prune out of the live-repo guard and paste it after.
  const undoAt = panel.indexOf("async function undoLast()");
  const from = panel.indexOf("prunePicks(", undoAt);
  const endMark = "commits);";
  const to = panel.indexOf(endMark, from) + endMark.length;
  assert.ok(
    undoAt >= 0 && from > undoAt && to > from,
    "control premise: the prune is present",
  );
  const guardAt = panel.indexOf(
    "if (useUiStore.getState().repoPath === repoPath)",
    undoAt,
  );
  const guardOpen = panel.indexOf("{", guardAt);
  const guardEnd = guardOpen + balanced(panel, guardOpen).length;
  assert.ok(from > guardOpen && to < guardEnd, "control premise: inside");
  const movedOut =
    panel.slice(0, from) +
    panel.slice(to, guardEnd) +
    panel.slice(from, to) +
    panel.slice(guardEnd);
  assert.deepEqual(
    checkUndoLast(movedOut),
    ["undoLast's prunePicks( prune sits outside the live-repo guard"],
    "control: the picks' prune moved out of the live-repo guard",
  );
  const setterAt = ui.search(/clearSelectedCommit:\s*\(\)\s*=>\s*set\(/);
  const setterEnd = ui.indexOf("settleCommitReveal: (hash) => {", setterAt);
  assert.ok(setterAt >= 0 && setterEnd > setterAt, "control premise: setter");
  const setter = ui.slice(setterAt, setterEnd);
  const inSetter = (snippet, replacement) =>
    ui.slice(0, setterAt) +
    mutate(setter, snippet, replacement) +
    ui.slice(setterEnd);
  assert.notDeepEqual(
    checkClearSelectedCommit(
      inSetter(
        "pendingCommitReveal: null,",
        "pendingCommitReveal: null, interactionEpoch: s.interactionEpoch + 1,",
      ),
    ),
    [],
    "control: the prune bumps the epoch",
  );
  const drop = setter.match(
    /\.\.\.picksPrunedTo\([^;]*?s\.selectedCommitHash\),\s*\),/,
  );
  assert.ok(drop, "control premise: the drop is present");
  assert.notDeepEqual(
    checkClearSelectedCommit(inSetter(drop[0], "commitPicks: null,")),
    [],
    "control: the prune drops every pick",
  );
  assert.notDeepEqual(
    checkClearSelectedCommit(
      inSetter(
        "pendingCommitReveal: null,",
        "pendingCommitReveal: s.pendingCommitReveal,",
      ),
    ),
    [],
    "control: the prune keeps the reveal",
  );
  const helperAt = ui.indexOf("function picksPrunedTo(");
  const helperEnd = ui.indexOf("function picksRenamed(", helperAt);
  assert.ok(helperAt >= 0 && helperEnd > helperAt, "control premise: helper");
  const inHelper = (snippet, replacement) =>
    ui.slice(0, helperAt) +
    mutate(ui.slice(helperAt, helperEnd), snippet, replacement) +
    ui.slice(helperEnd);
  for (const [snippet, replacement, name] of [
    [
      "pendingCommitReveal: null,",
      "pendingCommitReveal: null, interactionEpoch: s.interactionEpoch + 1,",
      "the picks' prune bumps the epoch",
    ],
    ["pendingCommitReveal: null,", "", "the picks' prune keeps the reveal"],
    ["selectedCommitHash: lastOne,", "", "the last pick isn't shown"],
    [
      "return { commitPicks: left };",
      "return { commitPicks: null };",
      "the picks' prune drops every pick",
    ],
    ["{ ...left,", "{ hashes: [], unbroken: true,", "the last pick is dropped"],
  ])
    assert.notDeepEqual(
      checkClearSelectedCommit(inHelper(snippet, replacement)),
      [],
      `control: ${name}`,
    );
});

test("amend and undo ask before replacing the commit box's message", () => {
  const panel = read(PANEL);
  const amend = read(AMEND);
  assert.deepEqual(checkAmend(amend), []);
  assert.notDeepEqual(
    checkUndoLast(
      mutate(
        panel,
        'ask(replacesMessageConfirm("undo", lastCommit.hash))',
        "true",
      ),
    ),
    [],
    "control: the undo prompt removed",
  );
  assert.notDeepEqual(
    checkAmend(
      mutate(amend, 'ask(replacesMessageConfirm("amend", hash))', "true"),
    ),
    [],
    "control: the amend prompt removed",
  );
});

for (const name of UNDO_TWINS) {
  test(`${name} matches commit.rs byte for byte`, () => {
    const rust = read(COMMIT_RS);
    const panel = read(PANEL);
    assert.deepEqual(checkUndoTwin(rust, panel, name), []);
    const tsSentence = constant(panel, `const ${name} =`);
    assert.notDeepEqual(
      checkUndoTwin(
        rust,
        mutate(panel, `"${tsSentence}"`, `"${tsSentence.replace(/[—;]/, "-")}"`),
        name,
      ),
      [],
      `control: the TS ${name} sentence drifts`,
    );
  });
}

test("constant() refuses a value holding an escape sequence", () => {
  assert.throws(
    () => constant('const X = "a\\";b";', "const X ="),
    /const X = holds a backslash: escape sequences aren't parsed/,
  );
  // Any backslash refuses, not just one before a quote.
  assert.throws(
    () => constant('const X = "a\\nb";', "const X ="),
    /const X = holds a backslash: escape sequences aren't parsed/,
  );
  assert.equal(constant('const X = "plain";', "const X ="), "plain");
});
