// Pins scripts/eol-convert.mjs. Pure functions run on literal answers and an
// injected spawn; integration cases build throwaway repos (core.autocrlf=true
// in each repo's own config writes the CRLF checkouts) and run the CLI as a
// child, or `run` in-process where a seam is injected, with an env built from
// scratch (temp HOME and XDG config, no system config or attributes). Every
// fixture asserts its own shape first (w/crlf rows where expected, a clean
// status where expected), so a git that did not write CRLF fails the fixture
// instead of passing vacuously. Negative controls mutate seams in the test,
// never the script.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ADD_ARGS,
  allPathLines,
  alternateEntries,
  attrFiltered,
  childGitEnv,
  classify,
  DIFF_FILES_ARGS,
  execBitDiffers,
  FILEMODE_ARGS,
  formatJournal,
  gitRunner,
  JOURNAL_ARGS,
  JOURNAL_HEADER,
  journalRecorder,
  LIST_ARGS,
  lineEndingsOnly,
  MARKS_ARGS,
  markEntries,
  parseJournal,
  parseJournalPath,
  parseToplevel,
  pathLines,
  pathState,
  pathspecVars,
  quotesByHand,
  readBlobs,
  readTextRows,
  relativeLocationVars,
  rewriteFile,
  run,
  SKIP,
  STAGE_ARGS,
  scriptFrom,
  shellArg,
  shownPath,
  sortUnchecked,
  stageEntries,
  WRITTEN,
  withChecks,
} from "./eol-convert.mjs";

const SCRIPT = fileURLToPath(new URL("./eol-convert.mjs", import.meta.url));
const REPO = dirname(dirname(SCRIPT));

const root = mkdtempSync(join(tmpdir(), "gd-eol-convert-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
const emptyConfig = join(root, "empty.gitconfig");
writeFileSync(emptyConfig, "");
const home = join(root, "home");
mkdirSync(join(home, "xdg"), { recursive: true });

/** An env holding only what node and git need plus `vars`. */
function childEnv(vars) {
  const env = { PATH: process.env.PATH ?? "" };
  for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, ...vars };
}

// Machine-wide and per-user git config and attributes (autocrlf, filters,
// hooks, signing) and any inherited GIT_* variable must not reach the
// fixtures or the CLI child.
const gitEnv = childEnv({
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, "xdg"),
  GIT_CEILING_DIRECTORIES: root,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
});

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitEnv,
    timeout: 30_000,
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function cli(cwd, args = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: gitEnv,
    timeout: 120_000,
  });
}

/** `run` in-process against a real repo, with seams. */
function runIn(cwd, argv, extra = {}) {
  const out = [];
  const err = [];
  const code = run({
    argv,
    cwd,
    env: gitEnv,
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    ...extra,
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

let fixtures = 0;
function freshDir(name) {
  fixtures += 1;
  const dir = join(root, `${name}-${fixtures}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function write(dir, rel, content) {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const NON_ASCII = `${String.fromCharCode(0x65e5, 0x672c)}/${String.fromCharCode(0xe9)}.txt`;
// The LF content of each text file the fixtures commit; all hold newlines, so
// each checks out CRLF under core.autocrlf=true.
const TEXT_FILES = {
  "root.txt": "root one\nroot two\n",
  "dir a/b c.txt": "space one\nspace two\n",
  [NON_ASCII]: "accent one\n",
  "sub/dir/inner.txt": "inner one\ninner two\n",
  "other/y.txt": "other\n",
  ".gitignore": "ignored.log\n",
};
const CRLF_PATHS = Object.keys(TEXT_FILES);
const MIXED = { path: "mixed.txt", lf: "m1\nm2\n", worktree: "m1\r\nm2\n" };
const EMPTY = "empty.txt";
const BINARY = {
  path: "bin.dat",
  bytes: Buffer.from([0, 1, 13, 10, 0, 13, 10, 255]),
};
const UNTRACKED = { path: "untracked.txt", text: "u1\r\nu2\r\n" };
const IGNORED = { path: "ignored.log", text: "i1\r\ni2\r\n" };
const RULE = "* text=auto eol=lf\n";
const crlfOf = (text) => text.replaceAll("\n", "\r\n");
const DIFFERS =
  "differs from the index beyond line endings \\(an edit, or a file added with git add -N\\): save it with LF line endings";
// The printed recovery forms, exactly; `<path>` is root-relative.
const CHECKOUT_FORM = "git checkout -- ':(top,literal)<path>'";
const DIFF_FORM = "git diff -- ':(top,literal)<path>'";
const DIFF_CACHED_FORM = "git diff --cached -- ':(top,literal)<path>'";
const RENORMALIZE_FORM = "git add --renormalize -- ':(top,literal)<path>'";
const CACHEINFO_FORM =
  "git update-index --add --cacheinfo '<mode>,<oid>,<path>'";
// update-index takes paths from the current folder: run from the top folder.
const NO_SKIP_FORM = "git update-index --no-skip-worktree -- '<path>'";
const NO_ASSUME_FORM = "git update-index --no-assume-unchanged -- '<path>'";
const CHECK_ATTR_FORM = "git check-attr text eol -- '<path>'";
const STATE_FORM = "git ls-files -s -v --eol -- ':(top,literal)<path>'";
const RECORDED_FORM = "git --no-replace-objects cat-file -p <oid>";
/** `text` quoted as the script's `shellArg` quotes a printed path. */
const shellQuoted = (text) => {
  if (!/[^A-Za-z0-9._/:-]/.test(text)) return text;
  const curly = `${String.fromCharCode(0x2018)}-${String.fromCharCode(0x201b)}`;
  return new RegExp(`['${curly}]`).test(text) ? text : `'${text}'`;
};
const HAND_QUOTE_LINE =
  "a path in the commands printed below holds a quote character, so quote it for your shell by hand before you run them";
/** The check command as the script prints it for a run from `cwd`. */
const checkCmd = (cwd, script = SCRIPT) =>
  `node ${shellQuoted(relative(cwd, script).replaceAll("\\", "/"))}`;
/** `path` C-escaped (backslashes and double quotes), as a quoted alternates
 *  entry carries it. */
const cQuoted = (path) => path.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
/** Indented path lines as printed. */
const lines = (...paths) => paths.map((p) => `eol-convert:   ${p}\n`).join("");
// The mark notes run from the top folder, so `top` is the check from there.
const skipNote = (top) =>
  `CRLF in the index but are marked skip-worktree, which hides their edits from git diff and git stash; from the repository's top folder clear the bit with \`${NO_SKIP_FORM}\`, then run \`${top}\` there`;
const assumeNote = (top) =>
  `CRLF in the index but are marked assume-unchanged, which hides their edits from git diff and git stash; from the repository's top folder clear the bit with \`${NO_ASSUME_FORM}\`, then run \`${top}\` there`;
const obstructedNote = (recheck) =>
  `CRLF in the index but something is in the way on their path (a checkout would delete it and everything in it); move it out of the way, then run \`${recheck}\` again`;
// Both causes in one wording: the listing cannot tell a missing rule from an
// overridden one.
const RULE_REMEDY =
  "if this branch lacks the `* text=auto eol=lf` line, merge an up-to-date master that carries it; if it has the line, a later .gitattributes line or the repository-local info/attributes file (which takes precedence; `git rev-parse --git-path info/attributes` names it) overrides it for these paths (from the repository's top folder, `git check-attr text eol -- '<path>'` shows what applies), so remove or change that override";
// The rule note sends the owner to the top folder, so `top` is the check there.
const ruleNoteFor = (top) =>
  `CRLF in the index but the .gitattributes rules in effect do not set eol=lf for them; ${RULE_REMEDY}, then run \`${top}\` there`;
const absentNote = (recheck) =>
  `CRLF in the index but are missing from the working tree; restore each with \`${CHECKOUT_FORM}\` (or delete it in a commit), then run \`${recheck}\` again`;
const linkedNote = (recheck) =>
  `CRLF in the index but a folder on their path is a symbolic link or junction (git refuses a path beyond a symbolic link and follows a junction outside the tree), so no git command is safe for them; replace the link with a real folder, then run \`${recheck}\` again`;
const RENORMALIZE_NOTE = `CRLF in the index (committed, or staged); --convert cannot fix these: renormalize each in a commit of its own with \`${RENORMALIZE_FORM}\`, which stages the whole working file, so commit or stash any other edit to that file first:`;
/** The file route's recovery note, re-checking with `recheck`. */
const interruptedFile = (recheck) =>
  `may have been damaged by an interrupted --convert; compare each with \`${DIFF_FORM}\` or with the content that run was writing, \`${RECORDED_FORM}\`, restore it by hand, and run \`${recheck}\` again; each record clears once its file matches the content that run recorded (apart from line endings), or once the file's change is staged or committed; until then --convert refuses:`;
/** Damaged records' lines, each with the recorded blob its index entry names. */
const damagedLines = (dir, ...paths) =>
  paths
    .map(
      (p) =>
        `eol-convert:   ${p} (recorded blob ${git(dir, ["rev-parse", `:0:${p}`]).trim()})\n`,
    )
    .join("");
/** The in-run damage note, re-checking with `recheck`. */
const inRunDamaged = (recheck) =>
  `failed partway through the rewrite and may be damaged; compare each with \`${DIFF_FORM}\`, restore it by hand, then run \`${recheck}\` again:`;
/** Journal recovery prints no checkout or update-index command and no
 *  deletion instruction. Path lines and quoted paths (quotes with no backtick
 *  inside) are dropped first, so a path such as `deleted-checkouts/` never
 *  counts. */
const assertReadOnly = (output) => {
  const prose = output
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("eol-convert:   "))
    .join("\n")
    .replace(/'[^'`\n]*'|"[^"`\n]*"/g, "''");
  assert.doesNotMatch(
    prose,
    /\bgit (checkout|update-index)\b|\bdelete (the journal|it|them|each|these|this)\b/i,
  );
};
const REFUSED =
  /--convert refuses until each record above that an interrupted --convert may have damaged clears, as its note says; the journal .* stays until then/;
const ADVISORY_TAIL =
  "the records named in the --convert journal above do not block, but inspect each before you run --convert, since the next --convert that gets past its checks drops them";
/** A journal mark note, re-checking with `recheck`. */
const markedNote = (mark, recheck) =>
  `may have been damaged by an interrupted --convert, but are marked ${mark}, which hides their edits from git diff and git stash; clear that mark, then run \`${recheck}\` again before you use git diff (the next check names any mark still set, then how to restore the file; the content that run was writing is \`${RECORDED_FORM}\`):`;
/** The argv of a printed pathspec form for `path`, quotes taken off. */
const formArgs = (form, path) =>
  form
    .split(" ")
    .slice(1)
    .map((word) =>
      word.replace(/^(['"])(.*)\1$/, "$2").replace("<path>", () => path),
    );
const journalOf = (dir) =>
  join(
    dir,
    git(dir, ["rev-parse", "--git-path", "eol-convert-journal"]).trim(),
  );

function initRepo(name, autocrlf = "true") {
  const dir = freshDir(name);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "user.email", "fixture@example.invalid"]);
  git(dir, ["config", "core.autocrlf", autocrlf]);
  return dir;
}

/** `path -> { index, worktree, attrs }` from `git ls-files -z --eol`. */
function eolMap(dir) {
  const map = new Map();
  for (const record of git(dir, ["ls-files", "-z", "--eol"]).split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const head = record.slice(0, tab);
    const [index, worktree] = head.split(/\s+/);
    // The whole attribute tail: `text=auto eol=lf` holds a space.
    map.set(record.slice(tab + 1), {
      index: index.slice(2),
      worktree: worktree.slice(2),
      attrs: head.slice(head.indexOf("attr/") + 5).trim(),
    });
  }
  return map;
}

function trackedStatus(dir) {
  return git(dir, [
    "--no-optional-locks",
    "status",
    "--porcelain",
    "--untracked-files=no",
  ]);
}

const stages = (dir) => git(dir, ["ls-files", "-s"]);
const origHead = (dir) =>
  join(dir, git(dir, ["rev-parse", "--git-path", "ORIG_HEAD"]).trim());

/** Asserts the fixture's shape: `crlf` paths checked out CRLF, `mixed` paths
 *  mixed, and (unless `dirty`) no tracked change. */
function assertShape(dir, { crlf = [], mixed = [], dirty = false } = {}) {
  const rows = eolMap(dir);
  for (const path of crlf) {
    assert.equal(rows.get(path)?.worktree, "crlf", `fixture: ${path} w/crlf`);
  }
  for (const path of mixed) {
    assert.equal(rows.get(path)?.worktree, "mixed", `fixture: ${path} mixed`);
  }
  if (!dirty) assert.equal(trackedStatus(dir), "", "fixture: clean status");
}

/**
 * The tree the owner's checkout has: text files committed with no
 * .gitattributes, deleted and checked out again under core.autocrlf=true (so
 * CRLF), then (`rule`) a commit adding `rule`, which leaves the checked-out
 * files CRLF. Also a mixed file, an empty file, a binary holding CRLF bytes,
 * `extra` files, and untracked and ignored CRLF files.
 */
function legacyRepo(name, { rule = RULE, extra = {}, dirty = false } = {}) {
  const dir = initRepo(name);
  const files = { ...TEXT_FILES, ...extra };
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  write(dir, MIXED.path, MIXED.lf);
  write(dir, EMPTY, "");
  write(dir, BINARY.path, BINARY.bytes);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "files"]);
  for (const path of [...Object.keys(files), MIXED.path]) {
    rmSync(join(dir, path));
  }
  git(dir, ["checkout", "--", ":/"]);
  // The add normalizes the mixed file back to the same blob and records its
  // new size: a size change alone reads as modified.
  write(dir, MIXED.path, MIXED.worktree);
  git(dir, ["add", MIXED.path]);
  if (rule) {
    write(dir, ".gitattributes", rule);
    git(dir, ["add", ".gitattributes"]);
    git(dir, ["commit", "-q", "-m", "rule"]);
  }
  write(dir, UNTRACKED.path, UNTRACKED.text);
  write(dir, IGNORED.path, IGNORED.text);
  assertShape(dir, {
    crlf: [...CRLF_PATHS, ...Object.keys(extra)],
    mixed: [MIXED.path],
    dirty,
  });
  return dir;
}

/** Every tracked file's bytes plus the index's, to compare across a refusal. */
function snapshot(dir) {
  const files = {};
  for (const path of git(dir, ["ls-files", "-z"]).split("\0")) {
    if (path !== "") files[path] = readFileSync(join(dir, path));
  }
  return { files, index: readFileSync(join(dir, ".git", "index")) };
}

function assertLf(dir, paths) {
  for (const path of paths) {
    assert.deepEqual(
      readFileSync(join(dir, path)),
      Buffer.from(TEXT_FILES[path]),
      path,
    );
  }
}

function assertConverted(dir) {
  for (const [path, row] of eolMap(dir)) {
    assert.ok(
      row.worktree !== "crlf" && row.worktree !== "mixed",
      `${path} still w/${row.worktree}`,
    );
  }
  assert.equal(trackedStatus(dir), "");
  assertLf(dir, CRLF_PATHS);
  assert.equal(readFileSync(join(dir, MIXED.path), "utf8"), MIXED.lf);
  assert.equal(readFileSync(join(dir, EMPTY), "utf8"), "");
}

const skipLine = (reason, path) =>
  new RegExp(
    `left as they are: ${reason}:\\neol-convert: {3}${path.replace(/[.[\]/]/g, (c) => `\\${c}`)}\\n`,
  );

// Text rows of the legacy fixture: TEXT_FILES, the mixed and empty files and
// .gitattributes (the binary is `i/-text`).
const LEGACY_TEXT = CRLF_PATHS.length + 3;

// ------------------------------------------------------------ integration

test("lf-tree check: an LF tree with the rule exits 0 naming the text count", () => {
  const dir = initRepo("lf");
  write(dir, ".gitattributes", RULE);
  write(dir, "a.txt", "a\n");
  write(dir, "b/c.txt", "c\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "lf"]);
  for (const row of eolMap(dir).values()) assert.equal(row.worktree, "lf");
  assertShape(dir);
  const result = cli(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /^eol-convert: all 3 checked text files are checked out LF$/m,
  );
});

test("legacy check: exit 1 with the exact counts, the paths and --convert", () => {
  const dir = legacyRepo("legacy-check");
  const before = snapshot(dir);
  const result = cli(dir);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stdout.includes(
      `${CRLF_PATHS.length} files checked out CRLF and 1 mixed, of ${LEGACY_TEXT} checked text files:`,
    ),
    result.stdout,
  );
  for (const path of ["root.txt", "dir a/b c.txt", NON_ASCII, "mixed.txt"]) {
    assert.ok(result.stdout.includes(`  ${path}\n`), path);
  }
  assert.ok(result.stdout.includes("--convert` (agents: ask the owner)"));
  assert.doesNotMatch(result.stdout, /merge an up-to-date master/);
  assert.deepEqual(snapshot(dir), before);
});

let convertedLegacy = null;
/** One legacy tree converted by the CLI, shared by the cases that read it;
 *  tests in a file run in order. */
function legacyConverted() {
  if (convertedLegacy === null) {
    const dir = legacyRepo("legacy-convert");
    const stagesBefore = stages(dir);
    const origHeadBefore = existsSync(origHead(dir));
    const result = cli(dir, ["--convert"]);
    convertedLegacy = { dir, result, stagesBefore, origHeadBefore };
  }
  return convertedLegacy;
}

test("legacy convert: exit 0, all LF, clean status, index blobs and ORIG_HEAD unchanged", () => {
  const { dir, result, stagesBefore, origHeadBefore } = legacyConverted();
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    new RegExp(`converted ${CRLF_PATHS.length + 1} files`),
  );
  assert.match(
    result.stdout,
    new RegExp(`all ${LEGACY_TEXT} checked text files are now checked out LF`),
  );
  assert.doesNotMatch(result.stdout, /refreshed/);
  assertConverted(dir);
  assert.equal(stages(dir), stagesBefore, "every index blob hash unchanged");
  assert.equal(origHeadBefore, false, "fixture: no ORIG_HEAD");
  assert.equal(existsSync(origHead(dir)), false, "ORIG_HEAD not created");
});

test("binary intact: a tracked binary with NUL and CRLF bytes is unchanged", () => {
  const { dir, result } = legacyConverted();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(eolMap(dir).get(BINARY.path)?.index, "-text");
  assert.deepEqual(readFileSync(join(dir, BINARY.path)), BINARY.bytes);
});

test("untracked survives: untracked and ignored CRLF files are unchanged", () => {
  const { dir, result } = legacyConverted();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dir, UNTRACKED.path), "utf8"), UNTRACKED.text);
  assert.equal(readFileSync(join(dir, IGNORED.path), "utf8"), IGNORED.text);
});

test("subfolder convert: from sub/dir, root and sibling files convert too", () => {
  const dir = legacyRepo("subfolder");
  const result = cli(join(dir, "sub", "dir"), ["--convert"]);
  assert.equal(result.status, 0, result.stderr);
  assertConverted(dir);
});

test("subfolder negative control: a relative listing from a subfolder misses the root", () => {
  const dir = legacyRepo("subfolder-read");
  const sub = join(dir, "sub", "dir");
  const whole = readTextRows(gitRunner(sub, gitEnv));
  const dotted = readTextRows(gitRunner(sub, gitEnv), [
    ...LIST_ARGS.slice(0, -1),
    ".",
  ]);
  assert.ok(dotted.length < whole.length, `${dotted.length} < ${whole.length}`);
  assert.ok(
    whole.some((r) => r.path.endsWith("root.txt") && r.worktree === "crlf"),
  );
  assert.ok(!dotted.some((r) => r.path.endsWith("root.txt")));
});

test("rule missing: check names the count instead of the hint; convert refuses with every byte and the index identical", () => {
  const dir = legacyRepo("no-rule", { rule: null });
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  assert.match(
    check.stdout,
    /do not set eol=lf for 7 of the 7 files listed above; if this branch lacks the `\* text=auto eol=lf` line, merge an up-to-date master/,
  );
  assert.doesNotMatch(check.stdout, /convert them with/);
  const before = snapshot(dir);
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 2, result.stdout);
  assert.match(
    result.stderr,
    /the \.gitattributes rules in effect do not set eol=lf for 7 of the 7 files checked out CRLF or mixed or with CRLF in the index; if this branch lacks .*merge an up-to-date master that carries[^\n]*:\neol-convert: {3}/,
  );
  assert.deepEqual(snapshot(dir), before);
});

test("dirty tree: a real edit is skipped, a staged CRLF copy converts", () => {
  const dir = legacyRepo("dirty");
  const edited = Buffer.from(`${crlfOf(TEXT_FILES["root.txt"])}local edit\r\n`);
  writeFileSync(join(dir, "root.txt"), edited);
  const staged = "other\nstaged\n";
  writeFileSync(join(dir, "other/y.txt"), staged);
  git(dir, ["add", "other/y.txt"]);
  writeFileSync(join(dir, "other/y.txt"), crlfOf(staged));
  assertShape(dir, { crlf: ["root.txt", "other/y.txt"], dirty: true });
  const stagedOid = git(dir, ["rev-parse", ":0:other/y.txt"]);

  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, skipLine(DIFFERS, "root.txt"));
  assert.match(result.stdout, /^eol-convert: 1 files left as they are: /m);
  assert.deepEqual(readFileSync(join(dir, "root.txt")), edited);
  assert.equal(readFileSync(join(dir, "other/y.txt"), "utf8"), staged);
  assert.equal(git(dir, ["rev-parse", ":0:other/y.txt"]), stagedOid);
  assertLf(dir, [
    "dir a/b c.txt",
    NON_ASCII,
    "sub/dir/inner.txt",
    ".gitignore",
  ]);
  assert.equal(trackedStatus(dir), "M  other/y.txt\n M root.txt\n");
});

test("merge in progress: the conflicted file is untouched, MERGE_HEAD stays", () => {
  const dir = legacyRepo("merging");
  git(dir, ["checkout", "-q", "-b", "side"]);
  writeFileSync(join(dir, "root.txt"), "side\n");
  git(dir, ["commit", "-q", "-am", "side"]);
  git(dir, ["checkout", "-q", "main"]);
  writeFileSync(join(dir, "root.txt"), "main\n");
  git(dir, ["commit", "-q", "-am", "main"]);
  const merge = spawnSync("git", ["merge", "-q", "side"], {
    cwd: dir,
    env: gitEnv,
    encoding: "utf8",
  });
  assert.equal(merge.status, 1, "fixture: the merge conflicts");
  // The user's resolution in progress, saved CRLF.
  const conflicted = Buffer.from(
    crlfOf(readFileSync(join(dir, "root.txt"), "utf8")),
  );
  writeFileSync(join(dir, "root.txt"), conflicted);
  const mergeHead = join(
    dir,
    git(dir, ["rev-parse", "--git-path", "MERGE_HEAD"]).trim(),
  );
  assert.ok(existsSync(mergeHead), "fixture: MERGE_HEAD");
  assertShape(dir, { crlf: ["root.txt", "other/y.txt"], dirty: true });

  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stdout,
    skipLine("unmerged \\(no stage-0 index entry\\)", "root.txt"),
  );
  assert.deepEqual(readFileSync(join(dir, "root.txt")), conflicted);
  assert.ok(existsSync(mergeHead), "MERGE_HEAD still present");
  assertLf(dir, ["dir a/b c.txt", NON_ASCII, "other/y.txt", ".gitignore"]);
});

test("assume-unchanged: a hidden edit is skipped and stays", () => {
  const dir = legacyRepo("assume-unchanged");
  git(dir, ["update-index", "--assume-unchanged", "root.txt"]);
  const edited = Buffer.from(
    `${crlfOf(TEXT_FILES["root.txt"])}hidden edit\r\n`,
  );
  writeFileSync(join(dir, "root.txt"), edited);
  // The status hides the edit, so nothing but the skip protects it.
  assert.equal(trackedStatus(dir), "", "fixture: status hides the edit");

  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stdout,
    skipLine("marked assume-unchanged or skip-worktree", "root.txt"),
  );
  assert.deepEqual(readFileSync(join(dir, "root.txt")), edited);
  assertLf(dir, ["dir a/b c.txt", "other/y.txt"]);

  // The descriptor compare protects the edit as well: the mark skip is a
  // second guard, and its reason text is what the test above pins.
  const blob = Buffer.from(git(dir, ["cat-file", "blob", ":0:root.txt"]));
  const outcome = rewriteFile({
    toplevel: dir,
    path: "root.txt",
    blob,
    mode: "100644",
    fileMode: false,
  });
  assert.equal(outcome, SKIP.differs);
  assert.deepEqual(readFileSync(join(dir, "root.txt")), edited);
});

test("literal pathspecs: a CRLF `[ab].txt` never stages a.txt's unstaged edit", () => {
  const dir = legacyRepo("literal", {
    extra: { "[ab].txt": "g1\ng2\n", "a.txt": "a1\na2\n" },
  });
  const edited = Buffer.from("a1\r\na2\r\nunstaged edit\r\n");
  writeFileSync(join(dir, "a.txt"), edited);
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, skipLine(DIFFERS, "a.txt"));
  assert.equal(readFileSync(join(dir, "[ab].txt"), "utf8"), "g1\ng2\n");
  assert.equal(git(dir, ["diff", "--cached", "--name-only"]), "");
  assert.deepEqual(readFileSync(join(dir, "a.txt")), edited);
});

test("descriptor compare: an edit saved right before the open is skipped and kept", () => {
  const dir = legacyRepo("before-open");
  const target = join(dir, "root.txt");
  const result = runIn(dir, ["--convert"], {
    beforeRewrite: (path) => {
      if (path === "root.txt") appendFileSync(target, "appended\r\n");
    },
  });
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stdout, skipLine(DIFFERS, "root.txt"));
  assert.deepEqual(
    readFileSync(target),
    Buffer.from(`${crlfOf(TEXT_FILES["root.txt"])}appended\r\n`),
  );
  assertLf(dir, ["other/y.txt", "sub/dir/inner.txt"]);
});

test("moved entry: the warning names mode and planned oid, and update-index restores it", () => {
  const dir = legacyRepo("moved");
  const target = join(dir, "root.txt");
  const staged = `${TEXT_FILES["root.txt"]}staged\n`;
  writeFileSync(target, staged);
  git(dir, ["add", "root.txt"]);
  writeFileSync(target, crlfOf(staged));
  const planned = git(dir, ["rev-parse", ":0:root.txt"]).trim();
  const result = runIn(dir, ["--convert"], {
    beforeAdd: () => appendFileSync(target, "late edit\n"),
  });
  assert.equal(result.code, 1, result.stdout);
  assert.ok(
    result.stderr.includes(
      `1 index entries changed between the plan and git add (an edit saved meanwhile, or another git command); check each with \`${DIFF_CACHED_FORM}\`, then restore its planned entry with \`${CACHEINFO_FORM}\`:\n`,
    ),
    result.stderr,
  );
  assert.doesNotMatch(result.stderr + result.stdout, /git restore/);
  const line = /^eol-convert: {3}([0-7]{6}),([0-9a-f]+),root\.txt$/m.exec(
    result.stderr,
  );
  assert.ok(line, result.stderr);
  assert.equal(line[2], planned);
  assert.notEqual(git(dir, ["rev-parse", ":0:root.txt"]).trim(), planned);
  // From a subfolder, the cacheinfo path still names the root file; `--add`
  // also recreates an entry removed meanwhile.
  git(dir, ["rm", "-q", "--cached", "root.txt"]);
  git(join(dir, "sub"), [
    ...formArgs(CACHEINFO_FORM, "x").slice(0, -1),
    `${line[1]},${line[2]},root.txt`,
  ]);
  assert.equal(git(dir, ["rev-parse", ":0:root.txt"]).trim(), planned);
});

test("crash repair: a run stopped before its add is finished by the next run", () => {
  const dir = legacyRepo("crash");
  const stagesBefore = stages(dir);
  assert.throws(
    () =>
      runIn(dir, ["--convert"], {
        beforeAdd: () => {
          throw new Error("simulated crash");
        },
      }),
    /simulated crash/,
  );
  assert.notEqual(trackedStatus(dir), "", "fixture: stale index entries");
  // The crashed run left every planned file on record, each an exact blob.
  const journal = journalOf(dir);
  assert.equal(
    parseJournal(readFileSync(journal)).length,
    CRLF_PATHS.length + 1,
  );
  const again = cli(dir, ["--convert"]);
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout + again.stderr, /interrupted/);
  assert.equal(existsSync(journal), false, "journal deleted");
  assert.match(again.stdout, /converted 0 files/);
  assert.match(
    again.stdout,
    new RegExp(
      `${CRLF_PATHS.length + 1} files were already LF; their index entries were refreshed`,
    ),
  );
  assertConverted(dir);
  assert.equal(stages(dir), stagesBefore);
});

test("journal intent: a file skipped as an edit is never on record; only the file damaged mid-write blocks", () => {
  const dir = legacyRepo("intent-order");
  const edited = join(dir, "other", "y.txt");
  const editedBytes = Buffer.from(crlfOf("other\nedited\n"));
  writeFileSync(edited, editedBytes);
  const named = `1 files ${interruptedFile(checkCmd(dir))}\n${damagedLines(dir, "root.txt")}`;
  assert.throws(
    () =>
      runIn(dir, ["--convert"], {
        rewrite: (args) => {
          if (args.path !== "root.txt") return rewriteFile(args);
          args.intent();
          writeFileSync(join(dir, args.path), args.blob.subarray(0, 4));
          throw new Error("EIO: write failed");
        },
        beforeAdd: () => {
          throw new Error("simulated kill");
        },
      }),
    /simulated kill/,
  );
  const recorded = parseJournal(readFileSync(journalOf(dir))).map(
    (e) => e.path,
  );
  assert.ok(recorded.includes("root.txt"), recorded.join());
  assert.ok(!recorded.includes("other/y.txt"), recorded.join());
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  assert.ok(check.stdout.includes(named), check.stdout);
  const refused = cli(dir, ["--convert"]);
  assert.equal(refused.status, 2, refused.stdout);
  assert.ok(refused.stderr.includes(named), refused.stderr);
  assertReadOnly(check.stdout + refused.stderr);
  assert.deepEqual(readFileSync(edited), editedBytes);
  git(dir, formArgs(CHECKOUT_FORM, "root.txt"));
  const again = cli(dir, ["--convert"]);
  assert.equal(again.status, 1, again.stderr);
  assert.match(again.stdout, skipLine(DIFFERS, "other/y.txt"));
  assert.deepEqual(readFileSync(edited), editedBytes);
  assert.equal(existsSync(journalOf(dir)), false, "journal deleted");
});

test("journal intent failure: that file is left byte-identical under its reason, the rest convert; a torn last record is dropped", () => {
  const dir = legacyRepo("intent-fail");
  const target = join(dir, "root.txt");
  const bytes = readFileSync(target);
  const result = runIn(dir, ["--convert"], {
    rewrite: (args) =>
      rewriteFile(
        args.path !== "root.txt"
          ? args
          : {
              ...args,
              intent: () => {
                throw new Error("ENOSPC: no space left");
              },
            },
      ),
  });
  assert.equal(result.code, 1, result.stderr);
  assert.match(
    result.stdout,
    skipLine(
      "could not be recorded in the --convert journal before the write",
      "root.txt",
    ),
  );
  assert.deepEqual(readFileSync(target), bytes);
  assertLf(dir, ["other/y.txt", "sub/dir/inner.txt"]);
  const journal = journalOf(dir);
  assert.equal(existsSync(journal), false, "journal deleted");
  // A record torn before its NUL names a file never written: dropped.
  const oid = git(dir, ["rev-parse", ":0:other/y.txt"]).trim();
  writeFileSync(
    journal,
    Buffer.concat([
      formatJournal([{ path: "other/y.txt", mode: "100644", oid }]),
      Buffer.from(`100644 ${oid}\troot.t`),
    ]),
  );
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  assert.doesNotMatch(check.stdout, /interrupted|changed since|root\.t\n/);
  const again = cli(dir, ["--convert"]);
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout + again.stderr, /root\.t\n/);
  assertConverted(dir);
  assert.equal(existsSync(journal), false, "journal deleted");
});

test("journal stale: damage staged over a record is listed with its recorded blob; an intact stale record is not; neither blocks", () => {
  const dir = legacyRepo("journal-stale");
  const broken = ["root.txt", "sub/dir/inner.txt"];
  const recordedOid = git(dir, ["rev-parse", ":0:root.txt"]).trim();
  assert.throws(
    () =>
      runIn(dir, ["--convert"], {
        rewrite: (args) => {
          if (!broken.includes(args.path)) return rewriteFile(args);
          args.intent();
          writeFileSync(join(dir, args.path), args.blob.subarray(0, 4));
          throw new Error("EIO: write failed");
        },
        beforeAdd: () => {
          throw new Error("simulated kill");
        },
      }),
    /simulated kill/,
  );
  // The damage is staged over root.txt's record, so `git diff` shows nothing;
  // other/y.txt's entry changes too but its file is still the recorded blob.
  git(dir, ["add", "root.txt"]);
  assert.equal(git(dir, ["diff", "--", "root.txt"]), "", "fixture: no diff");
  git(dir, ["update-index", "--chmod=+x", "other/y.txt"]);
  const stale = `1 files named in the --convert journal have an index entry that changed since the interrupted run and differ from the content that run recorded, so they may be damaged; compare each with its recorded content, \`${RECORDED_FORM}\`, and restore any damage by hand`;
  const listed = `eol-convert:   root.txt (recorded blob ${recordedOid})\n`;
  const damaged = `1 files ${interruptedFile(checkCmd(dir))}\n${damagedLines(dir, "sub/dir/inner.txt")}`;
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  assert.ok(
    check.stdout.includes(
      `${stale}; the next --convert that gets past its checks drops these records:\n${listed}`,
    ),
    check.stdout,
  );
  assert.ok(check.stdout.includes(damaged), check.stdout);
  assert.doesNotMatch(check.stdout, /other\/y\.txt/);
  // The printed command, from a subfolder: the recorded content, which the
  // working file is not.
  const shown = spawnSync(
    "git",
    ["--no-replace-objects", "cat-file", "-p", recordedOid],
    {
      cwd: join(dir, "sub"),
      env: gitEnv,
    },
  );
  assert.equal(shown.status, 0);
  assert.deepEqual(shown.stdout, Buffer.from(TEXT_FILES["root.txt"]));
  assert.notDeepEqual(readFileSync(join(dir, "root.txt")), shown.stdout);
  const refused = cli(dir, ["--convert"]);
  assert.equal(refused.status, 2, refused.stdout);
  assert.ok(refused.stderr.includes(damaged), refused.stderr);
  assert.ok(
    refused.stderr.includes(
      `${stale}; the next --convert that gets past its checks drops these records:\n${listed}`,
    ),
    refused.stderr,
  );
  assert.ok(
    refused.stderr.indexOf(listed) < refused.stderr.search(REFUSED),
    refused.stderr,
  );
  assert.match(
    refused.stderr,
    new RegExp(`stays until then; ${ADVISORY_TAIL}\n`),
  );
  assertReadOnly(check.stdout + refused.stderr);
  git(dir, formArgs(CHECKOUT_FORM, "sub/dir/inner.txt"));
  const again = cli(dir, ["--convert"]);
  assert.equal(again.status, 1, again.stderr);
  assert.ok(
    again.stdout.includes(
      `${stale}; they are dropped once this run gets past its checks:\n${listed}`,
    ),
    again.stdout,
  );
  assert.equal(existsSync(journalOf(dir)), false, "journal deleted");
  const after = cli(dir);
  assert.equal(after.status, 0, after.stdout);
});

test("committed CRLF cells: the renormalize line only by the allowlist; each other cell gets one condition's note, whose printed step leads to the next check", (t) => {
  const dir = initRepo("committed-cells", "false");
  const recheck = checkCmd(dir);
  const crlfText = "c1\r\nc2\r\n";
  const cells = [
    "ok",
    "unmerged",
    "gone",
    "folder",
    "skip",
    "assume",
    "bin",
    "link",
    "none",
  ];
  for (const cell of cells) write(dir, `${cell}.txt`, crlfText);
  write(dir, "linked/inner.txt", crlfText);
  write(dir, "sub/keep.txt", "k\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "crlf blobs"]);
  git(dir, ["checkout", "-q", "-b", "side"]);
  write(dir, "unmerged.txt", "side1\r\nside2\r\n");
  git(dir, ["commit", "-q", "-am", "side"]);
  git(dir, ["checkout", "-q", "main"]);
  write(dir, "unmerged.txt", "main1\r\nmain2\r\n");
  git(dir, ["commit", "-q", "-am", "main"]);
  write(dir, ".gitattributes", RULE);
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-q", "-m", "rule"]);
  const merge = spawnSync("git", ["merge", "-q", "side"], {
    cwd: dir,
    env: gitEnv,
    encoding: "utf8",
  });
  assert.equal(merge.status, 1, `fixture: a conflict ${merge.stdout}`);
  rmSync(join(dir, "gone.txt"));
  rmSync(join(dir, "folder.txt"));
  write(dir, "folder.txt/inside.txt", "untracked\n");
  git(dir, ["update-index", "--skip-worktree", "skip.txt"]);
  git(dir, ["update-index", "--assume-unchanged", "assume.txt"]);
  write(dir, "assume.txt", "c1\r\nc2\r\nhidden\r\n");
  write(dir, "bin.txt", "c1\0\r\nc2\r\n");
  write(dir, "none.txt", "abc");
  const symlinked = (name, target, type) => {
    rmSync(join(dir, name), { recursive: true });
    try {
      symlinkSync(target, join(dir, name), type);
      return true;
    } catch (err) {
      t.diagnostic(`${name} cell skipped: ${err.code}`);
      return false;
    }
  };
  const elsewhere = freshDir("cells-elsewhere");
  write(elsewhere, "inner.txt", crlfText);
  const link = symlinked("link.txt", "ok.txt", "file");
  const linked = symlinked("linked", elsewhere, "dir");
  if (!link) git(dir, ["update-index", "--force-remove", "link.txt"]);
  if (!linked) git(dir, ["update-index", "--force-remove", "linked/inner.txt"]);
  const rows = eolMap(dir);
  for (const path of [...cells.map((c) => `${c}.txt`), "linked/inner.txt"]) {
    if (
      (path === "link.txt" && !link) ||
      (path.startsWith("linked") && !linked)
    )
      continue;
    assert.equal(rows.get(path)?.index, "crlf", `fixture: ${path}`);
  }
  assert.equal(rows.get("bin.txt")?.worktree, "-text", "fixture: binary");
  assert.equal(rows.get("none.txt")?.worktree, "none", "fixture: no EOL");
  const notes = [
    `1 files have ${RENORMALIZE_NOTE}\n${lines("ok.txt")}`,
    `1 files have CRLF in the index but are unmerged; finish the merge (resolve each conflict and commit), then run \`${recheck}\` again:\n${lines("unmerged.txt")}`,
    `1 files have ${skipNote(recheck)}:\n${lines("skip.txt")}`,
    `1 files have ${assumeNote(recheck)}:\n${lines("assume.txt")}`,
    `1 files have ${absentNote(recheck)}:\n${lines("gone.txt")}`,
    `${link ? 2 : 1} files have ${obstructedNote(recheck)}:\n${lines("folder.txt (in the way: folder.txt)", ...(link ? ["link.txt (in the way: link.txt)"] : []))}`,
    `1 files have CRLF in the index but their working copy holds binary content (see the binary list), which a renormalize would stage as it is; fix the content first, then run \`${recheck}\` again:\n${lines("bin.txt")}`,
    `1 files have CRLF in the index but are in a state this script does not map; look at each with \`${STATE_FORM}\`, then run \`${recheck}\` again:\n${lines("none.txt")}`,
  ];
  if (linked)
    notes.push(
      `1 files have ${linkedNote(recheck)}:\n${lines("linked/inner.txt")}`,
    );
  for (const argv of [[], ["--convert"]]) {
    const result = cli(dir, argv);
    assert.equal(result.status, 1, `${argv}: ${result.stderr}`);
    for (const note of notes) {
      assert.ok(
        result.stdout.includes(note),
        `${argv}: ${note}\n${result.stdout}`,
      );
    }
  }
  assert.doesNotMatch(linkedNote(recheck), /`git /);
  // Each printed step as printed, in the state that prints it: pathspec forms
  // from a subfolder, update-index from the top folder as the notes say.
  const sub = join(dir, "sub");
  const index = (path) => eolMap(dir).get(path)?.index;
  git(sub, formArgs(RENORMALIZE_FORM, "ok.txt"));
  assert.equal(index("ok.txt"), "lf");
  git(dir, formArgs(NO_SKIP_FORM, "skip.txt"));
  git(dir, formArgs(NO_ASSUME_FORM, "assume.txt"));
  assert.match(git(sub, formArgs(DIFF_FORM, "assume.txt")), /^\+hidden/m);
  assert.match(git(sub, formArgs(STATE_FORM, "none.txt")), /i\/crlf\s+w\/none/);
  if (linked) {
    // What the linked note says git does: it refuses the path.
    const refused = spawnSync(
      "git",
      formArgs(RENORMALIZE_FORM, "linked/inner.txt"),
      {
        cwd: sub,
        env: gitEnv,
        encoding: "utf8",
      },
    );
    assert.equal(refused.status, 128, refused.stderr);
    assert.match(refused.stderr, /beyond a symbolic link/);
  }
  // What is in the way moves out (the untracked file inside goes with it),
  // then the next check names those paths missing and its checkout restores.
  const movedTo = freshDir("cells-moved-out");
  renameSync(join(dir, "folder.txt"), join(movedTo, "folder.txt"));
  if (link) renameSync(join(dir, "link.txt"), join(movedTo, "link.txt"));
  const missing = ["folder.txt", "gone.txt", ...(link ? ["link.txt"] : [])];
  const afterMove = cli(dir);
  assert.ok(
    afterMove.stdout.includes(
      `${missing.length} files have ${absentNote(recheck)}:\n${lines(...missing)}`,
    ),
    afterMove.stdout,
  );
  assert.equal(
    readFileSync(join(movedTo, "folder.txt", "inside.txt"), "utf8"),
    "untracked\n",
  );
  for (const path of missing) git(sub, formArgs(CHECKOUT_FORM, path));
  assert.equal(lstatSync(join(dir, "folder.txt")).isFile(), true);
  write(dir, "bin.txt", crlfText);
  write(dir, "unmerged.txt", "resolved\r\n");
  git(dir, ["add", "unmerged.txt"]);
  git(dir, ["commit", "-q", "-m", "merge"]);
  // The check run again: every cell whose step was taken now gets the plain
  // line, and the renormalize it prints works.
  const eligible = [
    "assume",
    "bin",
    "folder",
    "gone",
    ...(link ? ["link"] : []),
    "skip",
    // Measured: the resolved merge's add still stages a CRLF blob here.
    "unmerged",
  ].map((c) => `${c}.txt`);
  const again = cli(dir);
  assert.equal(again.status, 1, again.stderr);
  assert.ok(
    again.stdout.includes(
      `${eligible.length} files have ${RENORMALIZE_NOTE}\n${lines(...eligible)}`,
    ),
    again.stdout,
  );
  for (const path of eligible) {
    git(sub, formArgs(RENORMALIZE_FORM, path));
    assert.equal(index(path), "lf", path);
  }
  assert.equal(git(dir, ["show", ":assume.txt"]), "c1\nc2\nhidden\n");
});

test("combination matrix: a linked folder outranks the marks and the missing file; a mark note's step leads to the note for the file's real state", (t) => {
  const dir = initRepo("matrix", "false");
  const recheck = checkCmd(dir);
  const crlfText = "c1\r\nc2\r\n";
  const inLink = ["assume.txt", "gone.txt", "skip.txt"];
  const folders = [
    ["viajunc", "junction"],
    ["viasym", "dir"],
  ];
  for (const [folder] of folders) {
    for (const file of inLink) write(dir, `${folder}/${file}`, crlfText);
  }
  for (const file of ["assumegone.txt", "skipedit.txt", "skipgone.txt"]) {
    write(dir, file, crlfText);
  }
  write(dir, "sub/keep.txt", "k\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "crlf blobs"]);
  write(dir, ".gitattributes", RULE);
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-q", "-m", "rule"]);
  git(dir, [
    "update-index",
    "--skip-worktree",
    "viajunc/skip.txt",
    "viasym/skip.txt",
    "skipgone.txt",
    "skipedit.txt",
  ]);
  git(dir, [
    "update-index",
    "--assume-unchanged",
    "viajunc/assume.txt",
    "viasym/assume.txt",
    "assumegone.txt",
  ]);
  rmSync(join(dir, "skipgone.txt"));
  rmSync(join(dir, "assumegone.txt"));
  write(dir, "skipedit.txt", "c1\r\nc2\r\nhidden\r\n");
  const linkedPaths = [];
  for (const [folder, type] of folders) {
    const elsewhere = freshDir(`matrix-${folder}`);
    write(elsewhere, "skip.txt", crlfText);
    write(elsewhere, "assume.txt", crlfText);
    rmSync(join(dir, folder), { recursive: true });
    let made = type !== "junction" || process.platform === "win32";
    if (made) {
      try {
        symlinkSync(elsewhere, join(dir, folder), type);
      } catch (err) {
        t.diagnostic(`${folder} rows skipped: ${err.code}`);
        made = false;
      }
    } else t.diagnostic(`${folder} rows skipped: junctions are Windows-only`);
    const paths = inLink.map((file) => `${folder}/${file}`);
    if (made) linkedPaths.push(...paths);
    else git(dir, ["update-index", "--force-remove", ...paths]);
  }
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  if (linkedPaths.length > 0) {
    assert.ok(
      check.stdout.includes(
        `${linkedPaths.length} files have ${linkedNote(recheck)}:\n${lines(...linkedPaths)}`,
      ),
      check.stdout,
    );
  }
  assert.ok(
    check.stdout.includes(
      `2 files have ${skipNote(recheck)}:\n${lines("skipedit.txt", "skipgone.txt")}`,
    ),
    check.stdout,
  );
  assert.ok(
    check.stdout.includes(
      `1 files have ${assumeNote(recheck)}:\n${lines("assumegone.txt")}`,
    ),
    check.stdout,
  );
  // The mark notes' printed command, from the top folder; the next check then
  // names each file's real state.
  git(dir, formArgs(NO_SKIP_FORM, "skipgone.txt"));
  git(dir, formArgs(NO_SKIP_FORM, "skipedit.txt"));
  git(dir, formArgs(NO_ASSUME_FORM, "assumegone.txt"));
  const next = cli(dir);
  assert.equal(next.status, 1, next.stderr);
  assert.ok(
    next.stdout.includes(
      `2 files have ${absentNote(recheck)}:\n${lines("assumegone.txt", "skipgone.txt")}`,
    ),
    next.stdout,
  );
  assert.ok(
    next.stdout.includes(
      `1 files have ${RENORMALIZE_NOTE}\n${lines("skipedit.txt")}`,
    ),
    next.stdout,
  );
  assert.match(
    git(join(dir, "sub"), formArgs(DIFF_FORM, "skipedit.txt")),
    /^\+hidden/m,
  );
  if (linkedPaths.length > 0) {
    assert.ok(
      next.stdout.includes(
        `${linkedPaths.length} files have ${linkedNote(recheck)}:\n${lines(...linkedPaths)}`,
      ),
      next.stdout,
    );
  }
});

test("no eol rule: the rule note; --convert with stale records refuses before any write and claims no drop; a record whose blob is gone is marked", () => {
  const dir = initRepo("committed-norule", "false");
  const recheck = checkCmd(dir);
  write(dir, "norule.txt", "c1\r\nc2\r\n");
  write(dir, "a.txt", "a\n");
  write(dir, "sub/keep.txt", "k\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "files"]);
  write(dir, ".gitattributes", `${RULE}norule.txt !eol\n`);
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-q", "-m", "rule with a hole"]);
  // Positive control: the attribute tail carries eol=lf where the rule holds.
  assert.match(eolMap(dir).get("a.txt")?.attrs ?? "", /eol=lf/);
  assert.doesNotMatch(eolMap(dir).get("norule.txt")?.attrs ?? "", /eol=lf/);
  // The rule is in this tree (a.txt carries it), so the advice is the override.
  const first = cli(dir);
  assert.equal(first.status, 1, first.stderr);
  assert.ok(
    first.stdout.includes(
      `1 files have ${ruleNoteFor(recheck)}:\neol-convert:   norule.txt\n`,
    ),
    first.stdout,
  );
  assert.ok(
    first.stdout.includes(
      `do not set eol=lf for 1 of the 1 files listed above; ${RULE_REMEDY}, then convert`,
    ),
    first.stdout,
  );
  // The printed check-attr, from the top folder, shows the override.
  assert.match(
    git(dir, formArgs(CHECK_ATTR_FORM, "norule.txt")),
    /^norule\.txt: eol: unspecified$/m,
  );
  // Two stale records: a.txt (the index mode differs) is still its blob, so
  // it is listed nowhere; sub/keep.txt names a blob the store never held.
  const oid = git(dir, ["rev-parse", ":0:a.txt"]).trim();
  const goneOid = "e".repeat(40);
  const journal = journalOf(dir);
  writeFileSync(
    journal,
    formatJournal([
      { path: "a.txt", mode: "100755", oid },
      { path: "sub/keep.txt", mode: "100644", oid: goneOid },
    ]),
  );
  const bytes = readFileSync(journal);
  const gone = `1 files named in the --convert journal may have been damaged by an interrupted --convert, but the content that run recorded is not in the object store, so it cannot be compared; check each file and restore any damage by hand;`;
  const marker = `eol-convert:   sub/keep.txt (recorded blob ${goneOid}, not in the object store)\n`;
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  assert.ok(
    check.stdout.includes(
      `${gone} the next --convert that gets past its checks drops these records:\n${marker}`,
    ),
    check.stdout,
  );
  assert.doesNotMatch(check.stdout, /a\.txt|cat-file -p e/);
  const refused = cli(dir, ["--convert"]);
  assert.equal(refused.status, 2, refused.stdout);
  assert.match(
    refused.stderr,
    /do not set eol=lf.*a later \.gitattributes line or the repository-local info\/attributes file .*overrides it.*:\neol-convert: {3}norule\.txt\n/,
  );
  assert.ok(
    refused.stdout.includes(
      `${gone} they are dropped once this run gets past its checks:\n${marker}`,
    ),
    refused.stdout,
  );
  assert.doesNotMatch(refused.stdout + refused.stderr, /drops these records/);
  assert.deepEqual(readFileSync(journal), bytes);
  rmSync(journal);
  // The route: an up-to-date rule, then the check again prints the plain line.
  write(dir, ".gitattributes", RULE);
  git(dir, ["commit", "-q", "-am", "rule"]);
  const again = cli(dir);
  assert.ok(
    again.stdout.includes(
      `1 files have ${RENORMALIZE_NOTE}\neol-convert:   norule.txt\n`,
    ),
    again.stdout,
  );
  git(join(dir, "sub"), formArgs(RENORMALIZE_FORM, "norule.txt"));
  assert.equal(eolMap(dir).get("norule.txt")?.index, "lf");
  // A branch without the rule at all (no text row carries eol=lf): merge.
  const bare = initRepo("committed-no-rule-anywhere", "false");
  write(bare, "crlf.txt", "c1\r\nc2\r\n");
  write(bare, "lf.txt", "l\n");
  git(bare, ["add", "-A"]);
  git(bare, ["commit", "-q", "-m", "files"]);
  const merge = cli(bare);
  assert.equal(merge.status, 1, merge.stderr);
  assert.ok(
    merge.stdout.includes(
      `1 files have ${ruleNoteFor(checkCmd(bare))}:\neol-convert:   crlf.txt\n`,
    ),
    merge.stdout,
  );
  assert.ok(
    merge.stdout.includes(
      `do not set eol=lf for 1 of the 1 files listed above; ${RULE_REMEDY}, then convert`,
    ),
    merge.stdout,
  );
  // A per-pattern rule elsewhere (`managed/** text eol=lf`) gives the same
  // wording: nothing claims the root rule is in this tree.
  write(bare, ".gitattributes", "managed/** text eol=lf\n");
  write(bare, "managed/a.txt", "a\n");
  git(bare, ["add", "-A"]);
  git(bare, ["commit", "-q", "-m", "a per-pattern rule"]);
  const perPattern = cli(bare);
  assert.ok(
    perPattern.stdout.includes(
      `1 files have ${ruleNoteFor(checkCmd(bare))}:\neol-convert:   crlf.txt\n`,
    ),
    perPattern.stdout,
  );
  assert.doesNotMatch(perPattern.stdout, /this tree carries/);
});

test("something in the way: an untracked file where a tracked file's folder belongs, and a folder over a recorded file, get no checkout; the untracked content survives", () => {
  // (a) An untracked FILE `dir` where the tracked `dir/file.txt` needs a folder.
  const dir = initRepo("obstructed", "false");
  const recheck = checkCmd(dir);
  write(dir, "dir/file.txt", "c1\r\nc2\r\n");
  write(dir, "sub/keep.txt", "k\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "crlf blob"]);
  write(dir, ".gitattributes", RULE);
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-q", "-m", "rule"]);
  assert.equal(eolMap(dir).get("dir/file.txt")?.index, "crlf", "fixture");
  rmSync(join(dir, "dir"), { recursive: true });
  write(dir, "dir", "precious\n");
  const way = `1 files have ${obstructedNote(recheck)}:\neol-convert:   dir/file.txt (in the way: dir)\n`;
  for (const argv of [[], ["--convert"]]) {
    const result = cli(dir, argv);
    assert.equal(result.status, 1, `${argv}: ${result.stderr}`);
    assert.ok(result.stdout.includes(way), `${argv}: ${result.stdout}`);
    assert.ok(!result.stdout.includes(CHECKOUT_FORM), result.stdout);
    assert.equal(readFileSync(join(dir, "dir"), "utf8"), "precious\n");
    // ENOTDIR is something in the way, not a missing file.
    assert.doesNotMatch(
      result.stdout,
      /tracked files are not in the working tree/,
    );
    assert.match(
      result.stdout,
      /1 tracked files are not a regular file in the working tree and were not checked:\neol-convert: {3}dir\/file\.txt\n/,
    );
  }
  // Moved out of the way, the next check reads it missing; its checkout
  // restores the file.
  renameSync(join(dir, "dir"), join(freshDir("obstructed-moved"), "dir"));
  const next = cli(dir);
  assert.ok(
    next.stdout.includes(
      `1 files have ${absentNote(recheck)}:\n${lines("dir/file.txt")}`,
    ),
    next.stdout,
  );
  git(join(dir, "sub"), formArgs(CHECKOUT_FORM, "dir/file.txt"));
  assert.equal(
    readFileSync(join(dir, "dir", "file.txt"), "utf8"),
    "c1\r\nc2\r\n",
  );

  // (b) After an interrupted run, a folder holding an untracked file stands
  // where a recorded file was.
  const repo = legacyRepo("journal-obstructed");
  assert.throws(
    () =>
      runIn(repo, ["--convert"], {
        beforeAdd: () => {
          throw new Error("simulated kill");
        },
      }),
    /simulated kill/,
  );
  rmSync(join(repo, "root.txt"));
  write(repo, "root.txt/keep.me", "untracked\n");
  const journalWay = `1 files may have been damaged by an interrupted --convert, but something is in the way on their path; move it out of the way by hand, then restore each file from the content that run was writing, \`${RECORDED_FORM}\`, and run \`${checkCmd(repo)}\` again:\neol-convert:   root.txt (in the way: root.txt; recorded blob ${git(repo, ["rev-parse", ":0:root.txt"]).trim()})\n`;
  const check = cli(repo);
  assert.equal(check.status, 1, check.stderr);
  assert.ok(check.stdout.includes(journalWay), check.stdout);
  assert.ok(!check.stdout.includes(CHECKOUT_FORM), check.stdout);
  const refused = cli(repo, ["--convert"]);
  assert.equal(refused.status, 2, refused.stdout);
  assert.ok(refused.stderr.includes(journalWay), refused.stderr);
  assertReadOnly(check.stdout + refused.stderr);
  assert.equal(
    readFileSync(join(repo, "root.txt", "keep.me"), "utf8"),
    "untracked\n",
  );

  // (c) An edit made after an interrupted run's completed rewrite: the note
  // says to restore the file by hand and names no checkout.
  const edited = legacyRepo("journal-edit-after");
  assert.throws(
    () =>
      runIn(edited, ["--convert"], {
        beforeAdd: () => {
          throw new Error("simulated kill");
        },
      }),
    /simulated kill/,
  );
  appendFileSync(join(edited, "root.txt"), "edited after the run\n");
  const handRestore = cli(edited);
  assert.equal(handRestore.status, 1, handRestore.stderr);
  assert.ok(
    handRestore.stdout.includes(
      `1 files ${interruptedFile(checkCmd(edited))}\n${damagedLines(edited, "root.txt")}`,
    ),
    handRestore.stdout,
  );
  assertReadOnly(handRestore.stdout);
});

test("pathState: each answer, from real paths", (t) => {
  const dir = freshDir("path-state");
  write(dir, "real/file.txt", "x\n");
  write(dir, "blocker", "x\n");
  mkdirSync(join(dir, "folder.txt"));
  const state = (p) => pathState(dir, p);
  assert.deepEqual(state("real/file.txt"), {
    state: "file",
    at: "real/file.txt",
  });
  assert.deepEqual(state("real/gone.txt"), {
    state: "missing",
    at: "real/gone.txt",
  });
  assert.deepEqual(state("nope/deeper/x.txt"), {
    state: "missing",
    at: "nope",
  });
  assert.deepEqual(state("blocker/x.txt"), {
    state: "obstructed",
    at: "blocker",
  });
  assert.deepEqual(state("folder.txt"), { state: "notFile", at: "folder.txt" });
  const failing = (p) => {
    if (p.endsWith("real"))
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return lstatSync(p);
  };
  assert.deepEqual(pathState(dir, "real/file.txt", failing), {
    state: "unknown",
    at: "real",
  });
  try {
    symlinkSync(join(dir, "real"), join(dir, "via"), "dir");
  } catch (err) {
    t.diagnostic(`linked case skipped: ${err.code}`);
    return;
  }
  assert.deepEqual(state("via/file.txt"), { state: "linked", at: "via" });
});

test("file sync failure: a rewrite whose fsync fails is listed damaged and its journal record stays", () => {
  const dir = legacyRepo("fsync-fails");
  const planned = git(dir, ["rev-parse", ":0:root.txt"]).trim();
  const io = {
    lstatSync,
    openSync,
    fstatSync,
    readSync,
    writeSync,
    ftruncateSync,
    fsyncSync: () => {
      throw new Error("EIO: fsync failed");
    },
    closeSync,
  };
  const result = runIn(dir, ["--convert"], {
    rewrite: (args) =>
      args.path === "root.txt" ? rewriteFile(args, io) : rewriteFile(args),
  });
  assert.equal(result.code, 1, result.stdout);
  assert.ok(
    result.stderr.includes(
      `1 files ${inRunDamaged(checkCmd(dir))}\neol-convert:   root.txt (EIO: fsync failed)\n`,
    ),
    result.stderr,
  );
  assertReadOnly(result.stderr);
  assert.deepEqual(parseJournal(readFileSync(journalOf(dir))), [
    { path: "root.txt", mode: "100644", oid: planned },
  ]);
});

test("pathspec switches in the caller's shell: one warning line names them; without them, none", () => {
  assert.deepEqual(
    pathspecVars({
      git_literal_pathspecs: "1",
      GIT_ICASE_PATHSPECS: "",
      PATH: "x",
    }),
    ["git_literal_pathspecs"],
  );
  const dir = legacyRepo("pathspec-warning");
  const warning =
    "GIT_LITERAL_PATHSPECS is set in this shell and can change what the printed pathspecs match; unset it before running them";
  const set = spawnSync(process.execPath, [SCRIPT], {
    cwd: dir,
    encoding: "utf8",
    env: { ...gitEnv, GIT_LITERAL_PATHSPECS: "1" },
  });
  assert.equal(set.status, 1, set.stderr);
  assert.equal(set.stdout.split(warning).length - 1, 1, set.stdout);
  assert.ok(set.stdout.startsWith(`eol-convert: ${warning}\n`), set.stdout);
  const unset = cli(dir);
  assert.doesNotMatch(unset.stdout, /is set in this shell/);
});

test("mark notes: the re-check they print runs as printed from the top folder", () => {
  const dir = initRepo("mark-recheck", "false");
  write(dir, "skip.txt", "c1\r\nc2\r\n");
  write(dir, "sub/keep.txt", "k\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "files"]);
  write(dir, ".gitattributes", RULE);
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-q", "-m", "rule"]);
  git(dir, ["update-index", "--skip-worktree", "skip.txt"]);
  // Run from a subfolder: the mark note still prints the top folder's check.
  const fromSub = spawnSync(process.execPath, [SCRIPT], {
    cwd: join(dir, "sub"),
    encoding: "utf8",
    env: gitEnv,
  });
  const top = checkCmd(dir);
  assert.ok(
    fromSub.stdout.includes(
      `1 files have ${skipNote(top)}:\n${lines("skip.txt")}`,
    ),
    fromSub.stdout,
  );
  git(dir, formArgs(NO_SKIP_FORM, "skip.txt"));
  // The printed re-check names the script from the top folder.
  const rel = relative(dir, SCRIPT).replaceAll("\\", "/");
  assert.equal(top, checkCmd(dir));
  const printed = spawnSync(process.execPath, [rel], {
    cwd: dir,
    encoding: "utf8",
    env: gitEnv,
  });
  assert.equal(printed.status, 1, printed.stderr);
  assert.ok(
    printed.stdout.includes(
      `1 files have ${RENORMALIZE_NOTE}\n${lines("skip.txt")}`,
    ),
    printed.stdout,
  );
});

test("a script path with a space, & and $: the printed re-check is single-quoted and runs as displayed in Git Bash, PowerShell 7 and Windows PowerShell 5.1", (t) => {
  const scripts = join(root, "script space&$dir", "scripts");
  mkdirSync(scripts, { recursive: true });
  for (const file of [
    "eol-convert.mjs",
    "rust-container.mjs",
    "full-suite.mjs",
  ]) {
    writeFileSync(
      join(scripts, file),
      readFileSync(join(dirname(SCRIPT), file)),
    );
  }
  const copy = join(scripts, "eol-convert.mjs");
  const dir = initRepo("space-recheck", "false");
  write(dir, "skip.txt", "c1\r\nc2\r\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "files"]);
  write(dir, ".gitattributes", RULE);
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-q", "-m", "rule"]);
  git(dir, ["update-index", "--skip-worktree", "skip.txt"]);
  const first = spawnSync(process.execPath, [copy], {
    cwd: dir,
    encoding: "utf8",
    env: gitEnv,
  });
  const top = checkCmd(dir, copy);
  assert.match(top, /^node '.* .*&.*\$.*'$/, "fixture: space, & and $");
  assert.ok(
    first.stdout.includes(
      `1 files have ${skipNote(top)}:\n${lines("skip.txt")}`,
    ),
    first.stdout,
  );
  git(dir, formArgs(NO_SKIP_FORM, "skip.txt"));
  const shells =
    process.platform === "win32"
      ? [
          ["C:/Program Files/Git/bin/bash.exe", ["-c"]],
          ["pwsh", ["-NoProfile", "-NonInteractive", "-Command"]],
          ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command"]],
        ]
      : [["bash", ["-c"]]];
  // PowerShell does not start on the bare test env (measured): it gets the
  // profile folders it reads as well.
  const shellEnv = { ...gitEnv };
  for (const name of [
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "SystemDrive",
    "PATHEXT",
    "PSModulePath",
  ]) {
    if (process.env[name] !== undefined) shellEnv[name] = process.env[name];
  }
  let ran = 0;
  for (const [shell, args] of shells) {
    const printed = spawnSync(shell, [...args, top], {
      cwd: dir,
      encoding: "utf8",
      env: shellEnv,
    });
    if (printed.error?.code === "ENOENT") {
      t.diagnostic(`${shell} not found; skipped`);
      continue;
    }
    ran += 1;
    assert.equal(
      printed.status,
      1,
      `${shell}: ${printed.error ?? ""} ${printed.stderr} ${printed.stdout}`,
    );
    assert.ok(
      printed.stdout.includes(
        `1 files have ${RENORMALIZE_NOTE}\n${lines("skip.txt")}`,
      ),
      `${shell}: ${printed.stderr} ${printed.stdout}`,
    );
  }
  assert.ok(ran > 0, "no shell ran the printed command");
});

test("journal records: a missing blob and a stale record are advisory, a damaged one blocks; both modes print all three before --convert refuses, and a --convert past its checks drops the advisory ones", () => {
  const dir = initRepo("blob gone", "false");
  write(dir, "f.txt", "a\nb\n");
  write(dir, "g.txt", "g\n");
  write(dir, "s.txt", "s\n");
  write(dir, ".gitattributes", RULE);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "files"]);
  const goneOid = "e".repeat(40);
  git(dir, [
    "update-index",
    "--info-only",
    "--cacheinfo",
    `100644,${goneOid},f.txt`,
  ]);
  assert.equal(git(dir, ["rev-parse", ":0:f.txt"]).trim(), goneOid, "fixture");
  write(dir, "f.txt", "edited\n");
  const gOid = git(dir, ["rev-parse", ":0:g.txt"]).trim();
  const sOid = git(dir, ["rev-parse", ":0:s.txt"]).trim();
  write(dir, "g.txt", "damaged");
  write(dir, "s.txt", "s damaged\n");
  const journal = journalOf(dir);
  // s.txt's record names another mode than its index entry: stale.
  writeFileSync(
    journal,
    formatJournal([
      { path: "f.txt", mode: "100644", oid: goneOid },
      { path: "g.txt", mode: "100644", oid: gOid },
      { path: "s.txt", mode: "100755", oid: sOid },
    ]),
  );
  const bytes = readFileSync(journal);
  const damaged = `1 files ${interruptedFile(checkCmd(dir))}\n${damagedLines(dir, "g.txt")}`;
  const stale = `1 files named in the --convert journal have an index entry that changed since the interrupted run and differ from the content that run recorded, so they may be damaged; compare each with its recorded content, \`${RECORDED_FORM}\`, and restore any damage by hand`;
  const gone = `1 files named in the --convert journal may have been damaged by an interrupted --convert, but the content that run recorded is not in the object store, so it cannot be compared; check each file and restore any damage by hand`;
  const tail =
    "the next --convert that gets past its checks drops these records";
  const staleLines = `${stale}; ${tail}:\neol-convert:   s.txt (recorded blob ${sOid})\n`;
  const goneLines = `${gone}; ${tail}:\neol-convert:   f.txt (recorded blob ${goneOid}, not in the object store)\n`;
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  for (const note of [damaged, staleLines, goneLines]) {
    assert.ok(check.stdout.includes(note), `${note}\n${check.stdout}`);
  }
  const refused = cli(dir, ["--convert"]);
  assert.equal(refused.status, 2, refused.stdout);
  const refusal = refused.stderr.search(REFUSED);
  assert.ok(refusal > 0, refused.stderr);
  for (const note of [damaged, staleLines, goneLines]) {
    const at = refused.stderr.indexOf(note);
    assert.ok(at >= 0 && at < refusal, `${note}\n${refused.stderr}`);
  }
  assert.ok(
    refused.stderr.includes(`stays until then; ${ADVISORY_TAIL}\n`),
    refused.stderr,
  );
  // The journal path is quoted as printed: the folder name holds a space.
  assert.ok(
    refused.stderr.includes(`the journal ${shellQuoted(journal)} stays`),
    refused.stderr,
  );
  assert.ok(/\s/.test(journal), "fixture: a journal path with a space");
  assertReadOnly(check.stdout + refused.stderr);
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "edited\n");
  assert.equal(readFileSync(join(dir, "g.txt"), "utf8"), "damaged");
  assert.deepEqual(readFileSync(journal), bytes);

  // g.txt restored by hand leaves only advisory records. An index entry
  // naming a missing blob stops any --convert at its blob read, so f.txt is
  // staged first (its record stays advisory: the recorded blob is gone).
  write(dir, "g.txt", "g\n");
  git(dir, ["add", "f.txt"]);
  const freed = cli(dir, ["--convert"]);
  assert.equal(freed.status, 1, freed.stderr);
  const dropped = "they are dropped once this run gets past its checks";
  assert.ok(
    freed.stdout.includes(`${stale}; ${dropped}:`) &&
      freed.stdout.includes(`${gone}; ${dropped}:`),
    freed.stdout,
  );
  assert.doesNotMatch(freed.stderr, REFUSED);
  assertReadOnly(freed.stdout + freed.stderr);
  assert.equal(existsSync(journal), false, "journal dropped");
  assert.equal(readFileSync(join(dir, "s.txt"), "utf8"), "s damaged\n");
});

test("journal recovery reads the index marks first: an assume-unchanged or skip-worktree damaged file gets the clear-the-mark note, then the file note", () => {
  const repo = legacyRepo("journal-marks");
  const broken = ["root.txt", "sub/dir/inner.txt"];
  assert.throws(
    () =>
      runIn(repo, ["--convert"], {
        rewrite: (args) => {
          if (!broken.includes(args.path)) return rewriteFile(args);
          args.intent();
          writeFileSync(join(repo, args.path), args.blob.subarray(0, 4));
          throw new Error("EIO: write failed");
        },
        beforeAdd: () => {
          throw new Error("simulated kill");
        },
      }),
    /simulated kill/,
  );
  git(repo, ["update-index", "--assume-unchanged", "root.txt"]);
  git(repo, ["update-index", "--skip-worktree", "sub/dir/inner.txt"]);
  const recheck = checkCmd(repo);
  const marked = (mark, path) =>
    `1 files ${markedNote(mark, recheck)}\n${damagedLines(repo, path)}`;
  const check = cli(repo);
  assert.equal(check.status, 1, check.stderr);
  assert.ok(
    check.stdout.includes(marked("assume-unchanged", "root.txt")),
    check.stdout,
  );
  assert.ok(
    check.stdout.includes(marked("skip-worktree", "sub/dir/inner.txt")),
    check.stdout,
  );
  assert.ok(!check.stdout.includes(interruptedFile(recheck)), check.stdout);
  assertReadOnly(check.stdout);
  git(repo, ["update-index", "--no-assume-unchanged", "root.txt"]);
  git(repo, ["update-index", "--no-skip-worktree", "sub/dir/inner.txt"]);
  const next = cli(repo);
  assert.ok(
    next.stdout.includes(
      `2 files ${interruptedFile(recheck)}\n${damagedLines(repo, "root.txt", "sub/dir/inner.txt")}`,
    ),
    next.stdout,
  );
  assertReadOnly(next.stdout);
});

test("symlinked script: the CLI runs when started through a link", (t) => {
  const dir = legacyRepo("via-link");
  const link = join(freshDir("script-link"), "eol-convert.mjs");
  try {
    symlinkSync(SCRIPT, link, "file");
  } catch (err) {
    t.diagnostic(`link case skipped: ${err.code}`);
    return;
  }
  const result = spawnSync(process.execPath, [link], {
    cwd: dir,
    encoding: "utf8",
    env: gitEnv,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /files checked out CRLF and 1 mixed/);
});

test("unchecked paths behind a linked folder get their own line", (t) => {
  const dir = initRepo("unchecked-linked", "false");
  write(dir, ".gitattributes", RULE);
  write(dir, "via/x.txt", "x\n");
  write(dir, "a.txt", "a\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "files"]);
  rmSync(join(dir, "via"), { recursive: true });
  try {
    symlinkSync(join(root, "nowhere-at-all"), join(dir, "via"), "dir");
  } catch (err) {
    t.diagnostic(`linked case skipped: ${err.code}`);
    return;
  }
  const result = cli(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.includes(
      "1 tracked files sit behind a symbolic link or junction in the working tree and were not checked:\neol-convert:   via/x.txt\n",
    ),
    result.stdout,
  );
  assert.doesNotMatch(result.stdout, /not in the working tree/);
});

test("journal recorder: an append cut short is followed by a re-created journal holding exactly the recorded files; the folder is fsynced off Windows", () => {
  const dir = freshDir("recorder");
  const path = join(dir, "journal");
  const entry = (p) => ({ path: p, mode: "100644", oid: OID_A });
  let appends = 0;
  const cutting = {
    openSync,
    writeSync: (fd, buffer, offset, length) => {
      appends += 1;
      if (appends === 2) {
        writeSync(fd, buffer, offset, Math.floor(length / 2));
        throw new Error("EIO: cut short");
      }
      return writeSync(fd, buffer, offset, length);
    },
    fsyncSync,
    closeSync,
    writeFileSync,
    renameSync,
    rmSync,
    platform: "win32",
  };
  const recorder = journalRecorder(path, cutting);
  recorder.record(entry("a.txt"));
  assert.throws(() => recorder.record(entry("b.txt")), /cut short/);
  const torn = readFileSync(path);
  assert.notEqual(torn.at(-1), 0, "fixture: torn bytes trail the journal");
  assert.deepEqual(
    parseJournal(torn).map((e) => e.path),
    ["a.txt"],
  );
  recorder.record(entry("c.txt"));
  assert.deepEqual(
    parseJournal(readFileSync(path)).map((e) => e.path),
    ["a.txt", "c.txt"],
  );
  // Off Windows the folder is opened and fsynced after the creating rename.
  const opened = [];
  const synced = [];
  const posix = {
    ...cutting,
    writeSync,
    openSync: (p, flags) => {
      opened.push([p, flags]);
      return openSync(p, flags);
    },
    fsyncSync: (fd) => {
      synced.push(fd);
      try {
        fsyncSync(fd);
      } catch {
        // Windows refuses a folder fsync (EPERM); the call is what is pinned.
      }
    },
    platform: "linux",
  };
  journalRecorder(join(dir, "journal2"), posix).record(entry("a.txt"));
  assert.deepEqual(
    opened.map(([, flags]) => flags),
    ["wx", "r", "a"],
  );
  assert.deepEqual(opened[1], [dir, "r"]);
  assert.equal(synced.length, 3, "the temporary file, the folder, the append");
});

test("blocked journal: check prints the restore-first line instead of the --convert offer", () => {
  const dir = legacyRepo("blocked");
  const oid = git(dir, ["rev-parse", ":0:root.txt"]).trim();
  writeFileSync(join(dir, "root.txt"), "dam");
  const journal = journalOf(dir);
  writeFileSync(
    journal,
    formatJournal([{ path: "root.txt", mode: "100644", oid }]),
  );
  const blocked = cli(dir);
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.ok(
    blocked.stdout.includes(
      `1 files ${interruptedFile(checkCmd(dir))}\n${damagedLines(dir, "root.txt")}`,
    ),
    blocked.stdout,
  );
  assert.match(
    blocked.stdout,
    /^eol-convert: first clear each record above that an interrupted --convert may have damaged, as its note says, then run --convert$/m,
  );
  assert.doesNotMatch(blocked.stdout, /convert them with/);
  // A stale record beside it: the offer adds that it does not block.
  const yOid = git(dir, ["rev-parse", ":0:other/y.txt"]).trim();
  writeFileSync(join(dir, "other", "y.txt"), "edited\n");
  writeFileSync(
    journal,
    formatJournal([
      { path: "root.txt", mode: "100644", oid },
      { path: "other/y.txt", mode: "100755", oid: yOid },
    ]),
  );
  const both = cli(dir);
  assert.equal(both.status, 1, both.stderr);
  assert.ok(
    both.stdout.includes(
      `eol-convert: first clear each record above that an interrupted --convert may have damaged, as its note says, then run --convert; ${ADVISORY_TAIL}\n`,
    ),
    both.stdout,
  );
  assert.ok(both.stdout.includes("other/y.txt (recorded blob"), both.stdout);
  writeFileSync(join(dir, "other", "y.txt"), "other\r\n");
  rmSync(journal);
  const free = cli(dir);
  assert.equal(free.status, 1, free.stderr);
  assert.match(free.stdout, /convert them with `node .*--convert`/);
  assert.doesNotMatch(free.stdout, /first clear each record/);
});

test("relative location variables: from a subfolder of a nested repo, both modes exit 2 naming them with nothing changed; absolute values run", () => {
  const outer = initRepo("nested-outer", "false");
  write(outer, "outer.txt", "o1\r\no2\r\n");
  git(outer, ["add", "-A"]);
  git(outer, ["commit", "-q", "-m", "outer"]);
  const inner = join(outer, "inner");
  mkdirSync(join(inner, "sub"), { recursive: true });
  git(inner, ["init", "-q", "-b", "main"]);
  git(inner, ["config", "user.name", "Fixture"]);
  git(inner, ["config", "user.email", "fixture@example.invalid"]);
  write(inner, ".gitattributes", RULE);
  write(inner, "sub/a.txt", "a\nb\n");
  git(inner, ["add", "-A"]);
  git(inner, ["commit", "-q", "-m", "inner"]);
  const sub = join(inner, "sub");
  const withEnv = (vars, args) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: sub,
      encoding: "utf8",
      env: { ...gitEnv, ...vars },
      timeout: 120_000,
    });
  const before = [snapshot(outer), snapshot(inner)];
  for (const argv of [[], ["--convert"]]) {
    const result = withEnv({ GIT_DIR: "../.git", GIT_WORK_TREE: ".." }, argv);
    assert.equal(result.status, 2, `${argv}: ${result.stdout}`);
    assert.match(
      result.stderr,
      /GIT_DIR, GIT_WORK_TREE hold a relative path, .*set each to an absolute path or unset it/,
    );
    assert.deepEqual([snapshot(outer), snapshot(inner)], before, `${argv}`);
  }
  for (const argv of [[], ["--convert"]]) {
    const result = withEnv(
      { GIT_DIR: join(inner, ".git"), GIT_WORK_TREE: inner },
      argv,
    );
    assert.equal(result.status, 0, `${argv}: ${result.stderr}`);
    assert.match(result.stdout, /all 2 checked text files are/);
  }
});

test("failed add: exit 1, run --convert again, every written path listed", () => {
  const extra = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [`more/m${i}.txt`, `m${i}\nx\n`]),
  );
  const dir = legacyRepo("failed-add", { extra });
  const lock = join(dir, ".git", "index.lock");
  const result = runIn(dir, ["--convert"], {
    beforeAdd: () => writeFileSync(lock, ""),
  });
  rmSync(lock, { force: true });
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, /wrote 13 files; git add failed: /);
  assert.match(result.stderr, /run --convert again, which refreshes them:/);
  assert.match(
    result.stderr,
    /git may already have refreshed some of these index entries/,
  );
  assert.match(result.stderr, /^eol-convert: {3}rewritten files \(13\):$/m);
  assert.doesNotMatch(result.stderr, /index refreshes/);
  assert.doesNotMatch(result.stderr, /git add -- /);
  assert.doesNotMatch(result.stderr + result.stdout, /\+\d+ more/);
  assert.doesNotMatch(result.stdout, /converted/);
  for (const path of [...CRLF_PATHS, MIXED.path, ...Object.keys(extra)]) {
    assert.ok(result.stderr.includes(`  ${path}\n`), path);
  }
  const again = cli(dir, ["--convert"]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /13 files were already LF/);
  assert.equal(trackedStatus(dir), "");
});

test("exec bit: an unstaged chmod +x is skipped under core.fileMode=true", {
  skip: process.platform === "win32",
}, () => {
  const dir = legacyRepo("exec-bit");
  git(dir, ["config", "core.fileMode", "true"]);
  chmodSync(join(dir, "root.txt"), 0o755);
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stdout,
    skipLine(
      "its executable bit differs from the index \\(an unstaged mode change\\)",
      "root.txt",
    ),
  );
  assert.match(stages(dir), /^100644 [0-9a-f]+ 0\troot\.txt$/m);
});

test("hard link: a file with another link is skipped, the link unchanged", () => {
  const dir = legacyRepo("hard-link");
  const other = join(freshDir("hard-link-outside"), "link.txt");
  linkSync(join(dir, "root.txt"), other);
  const bytes = readFileSync(other);
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stdout,
    skipLine(
      "has other hard links, which an in-place rewrite would change too",
      "root.txt",
    ),
  );
  assert.deepEqual(readFileSync(other), bytes);
});

test("redirected parent: a junction or symlinked folder is skipped, the outside file unchanged", () => {
  const dir = legacyRepo("redirected");
  const outside = freshDir("redirected-outside");
  const inner = TEXT_FILES["sub/dir/inner.txt"];
  write(outside, "dir/inner.txt", crlfOf(inner));
  rmSync(join(dir, "sub"), { recursive: true });
  symlinkSync(outside, join(dir, "sub"), "junction");
  assertShape(dir, { crlf: ["sub/dir/inner.txt"], dirty: true });
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stdout,
    skipLine(
      "a parent folder is a symbolic link or junction",
      "sub/dir/inner.txt",
    ),
  );
  assert.equal(
    readFileSync(join(outside, "dir", "inner.txt"), "utf8"),
    crlfOf(inner),
  );
  assertLf(dir, ["root.txt", "other/y.txt"]);
});

test("ident: a file under ident is skipped and its staged blob stays", () => {
  const dir = legacyRepo("ident", {
    extra: { "id.txt": "$Id: deadbeef $\nline\n" },
  });
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  writeFileSync(join(dir, ".git", "info", "attributes"), "id.txt ident\n");
  const blob = git(dir, ["rev-parse", ":0:id.txt"]);
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stdout,
    skipLine(
      "a filter, ident or working-tree-encoding attribute applies",
      "id.txt",
    ),
  );
  assert.equal(git(dir, ["rev-parse", ":0:id.txt"]), blob);
});

test("env: pathspec variables and GIT_CONFIG are dropped, lazy fetch and replace refs are off for every git child", () => {
  for (const name of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS"]) {
    const dir = legacyRepo(`env-${name.toLowerCase()}`);
    const envs = [];
    const spawn = (cmd, args, opts) => {
      envs.push(opts.env);
      return spawnSync(cmd, args, opts);
    };
    // A GIT_CONFIG naming a file that sets core.fileMode=bogus would fail the
    // config read if it reached git.
    const bogus = join(freshDir("env-config"), "bogus.gitconfig");
    writeFileSync(bogus, "[core]\n\tfileMode = bogus\n");
    const env = { ...gitEnv, [name]: "1", Git_Config: bogus };
    const check = runIn(dir, [], { env, spawn });
    assert.equal(check.code, 1, `${name}: ${check.stderr}`);
    const convert = runIn(dir, ["--convert"], { env, spawn });
    assert.equal(convert.code, 0, `${name}: ${convert.stderr}`);
    assertConverted(dir);
    assert.ok(envs.length > 5);
    for (const childEnv of envs) {
      assert.equal(childEnv.GIT_NO_LAZY_FETCH, "1");
      assert.equal(childEnv.GIT_NO_REPLACE_OBJECTS, "1");
      for (const key of Object.keys(childEnv)) {
        assert.ok(
          !/^GIT_((LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS|CONFIG)$/i.test(key),
          key,
        );
      }
    }
  }
});

test("replace refs: a replaced stage-0 blob is compared as itself, so the file is skipped and the staged oid stays", () => {
  const dir = legacyRepo("replace");
  const planned = git(dir, ["rev-parse", ":0:root.txt"]).trim();
  const other = "replaced one\nreplaced two\n";
  write(dir, "other.blob", other);
  const replacement = git(dir, ["hash-object", "-w", "other.blob"]).trim();
  rmSync(join(dir, "other.blob"));
  git(dir, ["replace", planned, replacement]);
  writeFileSync(join(dir, "root.txt"), crlfOf(other));
  assertShape(dir, { crlf: ["root.txt"], dirty: true });
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, skipLine(DIFFERS, "root.txt"));
  assert.equal(readFileSync(join(dir, "root.txt"), "utf8"), crlfOf(other));
  assert.equal(git(dir, ["rev-parse", ":0:root.txt"]).trim(), planned);
  assertLf(dir, ["other/y.txt"]);
});

test("damaged: a rewrite that fails after writing is reported, its index entry and journal record stay, the next check names it", () => {
  const dir = legacyRepo("damaged");
  const planned = git(dir, ["rev-parse", ":0:root.txt"]).trim();
  const result = runIn(dir, ["--convert"], {
    rewrite: (args) => {
      if (args.path !== "root.txt") return rewriteFile(args);
      // Bytes that differ from the blob: a write cut short.
      args.intent();
      writeFileSync(join(dir, args.path), args.blob.subarray(0, 4));
      throw new Error("EIO: close failed");
    },
  });
  assert.equal(result.code, 1, result.stdout);
  assert.ok(
    result.stderr.includes(
      `1 files ${inRunDamaged(checkCmd(dir))}\neol-convert:   root.txt (EIO: close failed)\n`,
    ),
    result.stderr,
  );
  assertReadOnly(result.stderr);
  assert.equal(git(dir, ["rev-parse", ":0:root.txt"]).trim(), planned);
  assertLf(dir, ["other/y.txt"]);
  assert.equal(trackedStatus(dir), " M root.txt\n");
  // The journal keeps only the damaged file, with its planned entry.
  assert.deepEqual(parseJournal(readFileSync(journalOf(dir))), [
    { path: "root.txt", mode: "100644", oid: planned },
  ]);
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  assert.ok(
    check.stdout.includes(
      `1 files ${interruptedFile(checkCmd(dir))}\n${damagedLines(dir, "root.txt")}`,
    ),
    check.stdout,
  );
  // Restored by hand (here through a checkout from a subfolder), the file
  // matches its record, which then clears.
  git(join(dir, "sub"), formArgs(CHECKOUT_FORM, "root.txt"));
  assertLf(dir, ["root.txt"]);
  assert.equal(trackedStatus(dir), "");
});

test("held file: an open refusal leaves that file untouched and listed, the rest convert", () => {
  const dir = legacyRepo("held");
  const held = join(dir, "other", "y.txt");
  const heldBytes = readFileSync(held);
  const result = runIn(dir, ["--convert"], {
    rewrite: (args) =>
      args.path === "other/y.txt" ? SKIP.unwritable : rewriteFile(args),
  });
  assert.equal(result.code, 1, result.stderr);
  assert.match(
    result.stdout,
    skipLine(
      "could not open it for writing \\(held by another program, or read-only\\)",
      "other/y.txt",
    ),
  );
  assert.deepEqual(readFileSync(held), heldBytes);
  assertLf(dir, ["root.txt", "dir a/b c.txt", "sub/dir/inner.txt"]);
  assert.equal(trackedStatus(dir), "");
});

test("not a regular file: a candidate replaced by a folder before the open is skipped", () => {
  const dir = legacyRepo("folder");
  const result = runIn(dir, ["--convert"], {
    beforeRewrite: (path) => {
      if (path !== "root.txt") return;
      rmSync(join(dir, path));
      mkdirSync(join(dir, path));
    },
  });
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stdout, skipLine("not a regular file", "root.txt"));
  assertLf(dir, ["other/y.txt"]);
});

test("intent to add: a CRLF file added with git add -N is skipped with the remedy", () => {
  const dir = legacyRepo("intent");
  write(dir, "new.txt", "n1\r\nn2\r\n");
  git(dir, ["add", "-N", "new.txt"]);
  assert.equal(eolMap(dir).get("new.txt")?.worktree, "crlf", "fixture");
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, skipLine(DIFFERS, "new.txt"));
  assert.equal(readFileSync(join(dir, "new.txt"), "utf8"), "n1\r\nn2\r\n");
});

test("filter, eol=crlf and -text paths are never rewritten", () => {
  const extra = {
    "filt.txt": "f1\nf2\n",
    "enc.txt": "e1\ne2\n",
    "keep.bat": "b1\nb2\n",
    "raw.txt": "r1\nr2\n",
  };
  const dir = legacyRepo("attrs", {
    rule: `${RULE}filt.txt filter=noop\nenc.txt working-tree-encoding=UTF-8\nkeep.bat text eol=crlf\nraw.txt -text\n`,
    extra,
    dirty: true,
  });
  const bytes = Object.fromEntries(
    Object.keys(extra).map((p) => [p, readFileSync(join(dir, p))]),
  );
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stdout.includes(
      "2 files left as they are: a filter, ident or working-tree-encoding attribute applies:\neol-convert:   enc.txt\neol-convert:   filt.txt\n",
    ),
    result.stdout,
  );
  assert.doesNotMatch(result.stdout, /keep\.bat|raw\.txt/);
  for (const [path, before] of Object.entries(bytes)) {
    assert.deepEqual(readFileSync(join(dir, path)), before, path);
  }
  assertLf(dir, ["root.txt", "other/y.txt"]);
});

test("committed CRLF: listed with the per-path renormalize line, never rewritten", () => {
  const dir = initRepo("committed-crlf", "false");
  write(dir, "crlf.txt", "c1\r\nc2\r\n");
  write(dir, "lf.txt", "l\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "crlf blob"]);
  write(dir, ".gitattributes", RULE);
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-q", "-m", "rule"]);
  assert.equal(eolMap(dir).get("crlf.txt")?.index, "crlf", "fixture: i/crlf");
  assertShape(dir, { crlf: ["crlf.txt"] });
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  assert.match(
    check.stdout,
    /1 files have CRLF in the index \(committed, or staged\); --convert cannot fix/,
  );
  assert.match(check.stdout, /^eol-convert: {3}crlf\.txt$/m);
  assert.doesNotMatch(check.stdout, /checked out CRLF and/);
  const before = snapshot(dir);
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /converted 0 files/);
  const renormalize = `1 files have ${RENORMALIZE_NOTE}\neol-convert:   crlf.txt\n`;
  assert.ok(check.stdout.includes(renormalize), check.stdout);
  assert.ok(result.stdout.includes(renormalize), result.stdout);
  assert.doesNotMatch(check.stdout + result.stdout, /--renormalize :\//);
  assert.deepEqual(snapshot(dir), before);
});

test("not-a-repo: exit 2 outside any work tree, with git's reason", () => {
  const dir = freshDir("not-a-repo");
  const result = cli(dir);
  assert.equal(result.status, 2, result.stdout);
  assert.match(
    result.stderr,
    /not inside a git work tree \(fatal: not a git repository/,
  );
});

test("check never refreshes the index: a stat-dirty index keeps its bytes and mtime", () => {
  const dir = legacyRepo("check-no-refresh");
  const target = join(dir, "root.txt");
  writeFileSync(target, readFileSync(target));
  const later = new Date(Date.now() + 5_000);
  utimesSync(target, later, later);
  const indexPath = join(dir, ".git", "index");
  const bytes = readFileSync(indexPath);
  const { mtimeMs } = statSync(indexPath);

  const result = cli(dir);
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(readFileSync(indexPath), bytes);
  assert.equal(statSync(indexPath).mtimeMs, mtimeMs);

  // Control: a plain `git status` on the same tree rewrites the index, so the
  // assertion above can see a write.
  git(dir, ["status", "--porcelain"]);
  assert.notDeepEqual(readFileSync(indexPath), bytes, "control: bytes moved");
});

test("recorded spawns: git, no shell, reads time out, the add does not; check runs six reads, the journal path, stages and marks among them", () => {
  const dir = legacyRepo("recorded");
  const sub = join(dir, "sub", "dir");
  const record = () => {
    const calls = [];
    const spawn = (cmd, args, opts) => {
      const result = spawnSync(cmd, args, opts);
      calls.push({ cmd, args: [...args], opts, result });
      return result;
    };
    return { calls, spawn };
  };

  const check = record();
  assert.equal(runIn(sub, [], { spawn: check.spawn }).code, 1);
  assert.deepEqual(
    check.calls.map((c) => c.args),
    [
      ["rev-parse", "--is-inside-work-tree"],
      ["rev-parse", "--show-toplevel"],
      [...JOURNAL_ARGS],
      [...LIST_ARGS],
      [...STAGE_ARGS],
      [...MARKS_ARGS],
    ],
  );
  const checkTop = check.calls[1].result.stdout.toString("utf8").trim();
  assert.equal(check.calls[0].opts.cwd, sub);
  for (const call of check.calls.slice(1)) {
    assert.equal(call.opts.cwd, call === check.calls[1] ? sub : checkTop);
  }

  const convert = record();
  assert.equal(runIn(sub, ["--convert"], { spawn: convert.spawn }).code, 0);
  const toplevel = convert.calls[1].result.stdout.toString("utf8").trim();
  for (const [i, call] of [...check.calls, ...convert.calls].entries()) {
    assert.equal(call.cmd, "git", `call ${i}`);
    assert.equal(call.opts.shell, false, `call ${i}`);
  }
  assert.equal(convert.calls[0].opts.cwd, sub);
  for (const call of convert.calls.slice(2)) {
    assert.equal(call.opts.cwd, toplevel, call.args.join(" "));
  }
  const add = convert.calls.find((c) => c.args.includes("add"));
  assert.deepEqual(add.args, [...ADD_ARGS]);
  assert.equal(add.opts.timeout, undefined, "no timeout on the write");
  for (const call of [...check.calls, ...convert.calls]) {
    if (call === add) continue;
    assert.equal(call.opts.timeout, 120_000, call.args.join(" "));
  }
  const argsOf = convert.calls.map((c) => c.args.join(" "));
  assert.ok(argsOf.includes(DIFF_FILES_ARGS.join(" ")));
  assert.ok(argsOf.includes(FILEMODE_ARGS.join(" ")));
  for (const call of convert.calls) {
    assert.ok(
      !["rm", "reset", "checkout", "status", "restore"].includes(call.args[0]),
      call.args.join(" "),
    );
  }
});

test("recovery forms: from a subfolder each names the root-relative path, literally", () => {
  const dir = initRepo("top-literal", "false");
  const files = {
    "root.txt": "root\n",
    "sub/root.txt": "sub\n",
    "[ab].txt": "glob\n",
    "a.txt": "a\n",
  };
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "files"]);
  const sub = join(dir, "sub");
  const editAll = () => {
    for (const path of Object.keys(files)) write(dir, path, "edited\n");
  };
  const text = (path) => readFileSync(join(dir, path), "utf8");

  // Control: the old form resolves the path from the caller's folder.
  editAll();
  git(sub, ["--literal-pathspecs", "checkout", "--", "root.txt"]);
  assert.equal(text("sub/root.txt"), "sub\n", "control: sub/root.txt restored");
  assert.equal(text("root.txt"), "edited\n", "control: root.txt left edited");

  editAll();
  for (const path of ["root.txt", "[ab].txt"]) {
    git(sub, formArgs(CHECKOUT_FORM, path));
  }
  assert.equal(text("root.txt"), "root\n");
  assert.equal(text("[ab].txt"), "glob\n");
  assert.equal(text("sub/root.txt"), "edited\n");
  assert.equal(text("a.txt"), "edited\n");

  const diff = git(sub, formArgs(DIFF_FORM, "sub/root.txt"));
  assert.ok(diff.includes("diff --git a/sub/root.txt b/sub/root.txt"), diff);
  assert.doesNotMatch(diff, /a\/root\.txt|a\/a\.txt/);
  git(sub, formArgs(RENORMALIZE_FORM, "a.txt"));
  assert.equal(git(dir, ["diff", "--cached", "--name-only"]), "a.txt\n");
  const cached = git(sub, formArgs(DIFF_CACHED_FORM, "a.txt"));
  assert.ok(cached.includes("diff --git a/a.txt b/a.txt"), cached);
});

const BINARY_LIST = `tracked text files hold binary content in the working tree (for example a NUL, or a lone CR such as an interrupted rewrite can leave); compare each with the index (\`${DIFF_FORM}\`):`;

test("binary working copy: a text file holding a NUL is listed in check and convert, not counted, never rewritten", () => {
  const dir = legacyRepo("binary-copy");
  const target = join(dir, "other", "y.txt");
  const bytes = Buffer.from("other\0\r\n");
  writeFileSync(target, bytes);
  assert.equal(eolMap(dir).get("other/y.txt")?.worktree, "-text", "fixture");
  const listed = `1 ${BINARY_LIST}\neol-convert:   other/y.txt\n`;
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  assert.ok(
    check.stdout.includes(
      `${CRLF_PATHS.length - 1} files checked out CRLF and 1 mixed, of ${LEGACY_TEXT - 1} checked text files:`,
    ),
    check.stdout,
  );
  assert.ok(check.stdout.includes(listed), check.stdout);
  const result = cli(dir, ["--convert"]);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stdout.includes(listed), result.stdout);
  assert.deepEqual(readFileSync(target), bytes);
  assertLf(dir, ["root.txt", "sub/dir/inner.txt"]);
  // Nothing else to convert: still listed, still exit 1.
  const again = cli(dir, ["--convert"]);
  assert.equal(again.status, 1, again.stderr);
  assert.match(again.stdout, /^eol-convert: nothing to convert: /m);
  assert.ok(again.stdout.includes(listed), again.stdout);
});

test("journal: a kill between the write and the truncate is named by check; convert refuses until it is restored", () => {
  const dir = legacyRepo("journal-kill");
  const journal = journalOf(dir);
  assert.throws(
    () =>
      runIn(dir, ["--convert"], {
        rewrite: (args) => {
          if (args.path !== "root.txt") return rewriteFile(args);
          args.intent();
          const fd = openSync(join(dir, args.path), "r+");
          writeSync(fd, args.blob, 0, args.blob.length, 0);
          closeSync(fd);
          return WRITTEN;
        },
        beforeAdd: () => {
          throw new Error("simulated kill");
        },
      }),
    /simulated kill/,
  );
  assert.equal(eolMap(dir).get("root.txt")?.worktree, "mixed", "fixture");
  const journalBytes = readFileSync(journal);
  const named = `1 files ${interruptedFile(checkCmd(dir))}\n${damagedLines(dir, "root.txt")}`;
  const check = cli(dir);
  assert.equal(check.status, 1, check.stderr);
  assert.ok(check.stdout.includes(named), check.stdout);
  assert.deepEqual(readFileSync(journal), journalBytes);
  const before = snapshot(dir);
  const refused = cli(dir, ["--convert"]);
  assert.equal(refused.status, 2, refused.stdout);
  assert.ok(refused.stderr.includes(named), refused.stderr);
  assertReadOnly(check.stdout + refused.stderr);
  assert.match(refused.stderr, REFUSED);
  assert.doesNotMatch(refused.stderr, /do not block/);
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(readFileSync(journal), journalBytes);

  git(dir, formArgs(CHECKOUT_FORM, "root.txt"));
  const again = cli(dir, ["--convert"]);
  assert.equal(again.status, 0, again.stderr);
  assertConverted(dir);
  assert.equal(existsSync(journal), false, "journal deleted");
});

test("journal: check leaves an intact journal's bytes and mtime; convert with nothing to do deletes it", () => {
  const dir = initRepo("journal-intact");
  write(dir, ".gitattributes", RULE);
  write(dir, "a.txt", "a\nb\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "lf"]);
  const journal = journalOf(dir);
  const oid = git(dir, ["rev-parse", ":0:a.txt"]).trim();
  writeFileSync(
    journal,
    formatJournal([{ path: "a.txt", mode: "100644", oid }]),
  );
  const past = new Date(Date.now() - 60_000);
  utimesSync(journal, past, past);
  const bytes = readFileSync(journal);
  const { mtimeMs } = statSync(journal);
  const check = cli(dir);
  assert.equal(check.status, 0, check.stderr);
  assert.doesNotMatch(check.stdout, /interrupted/);
  assert.deepEqual(readFileSync(journal), bytes);
  assert.equal(statSync(journal).mtimeMs, mtimeMs);
  const convert = cli(dir, ["--convert"]);
  assert.equal(convert.status, 0, convert.stderr);
  assert.match(convert.stdout, /nothing to convert/);
  assert.equal(existsSync(journal), false);
});

test("journal: a malformed journal exits 2 in check and convert, naming it", () => {
  const dir = initRepo("journal-bad");
  write(dir, ".gitattributes", RULE);
  write(dir, "a.txt", "a\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "lf"]);
  const journal = journalOf(dir);
  const oid = git(dir, ["rev-parse", ":0:a.txt"]).trim();
  const record = `100644 ${oid}\ta.txt\0`;
  const cases = {
    "bad header": "eol-convert journal v2\n",
    "bad oid": `${JOURNAL_HEADER}100644 ${"z".repeat(40)}\ta.txt\0`,
    "bad mode": `${JOURNAL_HEADER}100664 ${oid}\ta.txt\0`,
    "duplicate path": `${JOURNAL_HEADER}${record}${record}`,
  };
  for (const [name, content] of Object.entries(cases)) {
    writeFileSync(journal, content);
    for (const argv of [[], ["--convert"]]) {
      const result = runIn(dir, argv);
      assert.equal(result.code, 2, `${name} ${argv}: ${result.stdout}`);
      assert.ok(
        result.stderr.includes(
          `the --convert journal ${journal} is not one this script wrote`,
        ),
        `${name}: ${result.stderr}`,
      );
      assert.match(
        result.stderr,
        /then move the journal aside \(keep it: it may name damaged files\) so --convert can run/,
      );
      assertReadOnly(result.stderr);
      assert.equal(readFileSync(journal, "utf8"), content, name);
    }
  }
});

test("real .gitattributes: a CRLF text checkout comes back LF, a binary byte-identical", () => {
  const real = readFileSync(join(REPO, ".gitattributes"), "utf8");
  const ruleLine = /^\* text=auto eol=lf\r?\n/m;
  assert.match(real, ruleLine, "fixture: the repo carries the rule");
  const textFile = "notes.txt";
  const textLf = "one\ntwo\n";
  const binFile = "blob.dat";
  const binBytes = Buffer.from([0, 1, 13, 10, 0, 13, 10, 255]);
  const checkoutWith = (attributes) => {
    const dir = initRepo("real-attrs");
    write(dir, textFile, textLf);
    write(dir, binFile, binBytes);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "files"]);
    rmSync(join(dir, textFile));
    git(dir, ["checkout", "--", textFile]);
    assert.equal(readFileSync(join(dir, textFile), "utf8"), crlfOf(textLf));
    write(dir, ".gitattributes", attributes);
    git(dir, ["add", ".gitattributes"]);
    git(dir, ["commit", "-q", "-m", "attributes"]);
    for (const path of [textFile, binFile]) rmSync(join(dir, path));
    git(dir, ["checkout", "--", textFile, binFile]);
    return dir;
  };
  const dir = checkoutWith(real);
  assert.equal(readFileSync(join(dir, textFile), "utf8"), textLf);
  assert.deepEqual(readFileSync(join(dir, binFile)), binBytes);
  // Control: without the rule line the text file comes back CRLF.
  const control = checkoutWith(real.replace(ruleLine, ""));
  assert.equal(readFileSync(join(control, textFile), "utf8"), crlfOf(textLf));
  assert.deepEqual(readFileSync(join(control, binFile)), binBytes);
});

// ------------------------------------------------------------ unit

function listing(records) {
  return Buffer.from(records.map((record) => `${record}\0`).join(""));
}

const FAKE_TOP = join(root, "fake-top");
mkdirSync(FAKE_TOP);
const OID_A = "a".repeat(40);
const OID_B = "b".repeat(40);
const LEGACY_LISTING = listing([
  "i/lf    w/crlf  attr/text=auto eol=lf \ta.txt",
  "i/lf    w/lf    attr/text=auto eol=lf \tb.txt",
]);
const ALL_LF = listing([
  "i/lf    w/lf    attr/text=auto eol=lf \ta.txt",
  "i/lf    w/lf    attr/text=auto eol=lf \tb.txt",
]);
const ADD_KEY = ADD_ARGS.join(" ");

/** A spawn answering from a table (args joined by spaces -> answer, or a list
 *  of answers given in turn, the last repeating); unknown args fail. Records
 *  every call. */
function fakeSpawn(overrides = {}) {
  const table = {
    "rev-parse --is-inside-work-tree": { stdout: "true\n" },
    "rev-parse --show-toplevel": { stdout: `${FAKE_TOP}\n` },
    // A folder of its own per run: a convert writes and deletes the journal.
    [JOURNAL_ARGS.join(" ")]: {
      stdout: `${join(freshDir("fake-git"), "eol-convert-journal")}\n`,
    },
    "ls-files -z --eol -- :/": { stdout: LEGACY_LISTING },
    "diff-files --name-only -z -- :/": { stdout: "" },
    "config --bool --get core.fileMode": { stdout: "false\n" },
    "ls-files -z -v -- :/": { stdout: "H a.txt\0H b.txt\0" },
    "ls-files -s -z -- :/": {
      stdout: listing([`100644 ${OID_A} 0\ta.txt`, `100644 ${OID_B} 0\tb.txt`]),
    },
    "check-attr -z --stdin filter working-tree-encoding ident": {
      stdout: listing([
        "a.txt",
        "filter",
        "unspecified",
        "a.txt",
        "working-tree-encoding",
        "unspecified",
        "a.txt",
        "ident",
        "unspecified",
      ]),
    },
    "cat-file --batch": { stdout: `${OID_A} blob 2\na\n\n` },
    [ADD_KEY]: { stdout: "" },
    ...overrides,
  };
  const calls = [];
  const spawn = (_cmd, args) => {
    const key = args.join(" ");
    calls.push(key);
    let answer = table[key] ?? {
      status: 1,
      stderr: `fatal: unexpected ${key}`,
    };
    if (Array.isArray(answer))
      answer = answer.length > 1 ? answer.shift() : answer[0];
    return {
      status: answer.status === undefined ? 0 : answer.status,
      signal: null,
      error: answer.error,
      stdout: Buffer.from(answer.stdout ?? ""),
      stderr: Buffer.from(answer.stderr ?? ""),
    };
  };
  return { spawn, calls };
}

function runFake(argv, overrides, extra = {}) {
  const { spawn, calls } = fakeSpawn(overrides);
  const out = [];
  const err = [];
  const rewrites = [];
  const code = run({
    argv,
    cwd: FAKE_TOP,
    env: {},
    spawn,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    // Puts the file on record as rewriteFile would, right before its write.
    rewrite: (args) => {
      rewrites.push(args.path);
      try {
        args.intent();
      } catch {
        return SKIP.unrecorded;
      }
      return WRITTEN;
    },
    ...extra,
  });
  return { code, out: out.join(""), err: err.join(""), calls, rewrites };
}

const answer = (stdout) => () => ({ ok: true, status: 0, stdout, stderr: "" });
/** An `ls-files -v` answer tagging each of `paths` H. */
const marksOf = (paths) => ({ stdout: paths.map((p) => `H ${p}\0`).join("") });
/** A stage answer listing each of `paths` at stage 0. */
const stage0Of = (paths) => ({
  stdout: listing(paths.map((p) => `100644 ${OID_A} 0\t${p}`)),
});

test("gitRunner: a null status, a signal or a spawn error is a failure", () => {
  const cases = [
    [
      { status: null, signal: null, error: new Error("spawn git ENOENT") },
      false,
      /ENOENT/,
    ],
    [
      { status: 0, signal: null, error: new Error("write EPIPE") },
      false,
      /EPIPE/,
    ],
    [{ status: null, signal: "SIGTERM" }, false, /SIGTERM/],
    [{ status: 1, signal: null }, false, /^$/],
    [{ status: 0, signal: "SIGKILL" }, false, /SIGKILL/],
    [{ status: 0, signal: null }, true, /^$/],
  ];
  for (const [result, ok, stderr] of cases) {
    const runGit = gitRunner("x", {}, () => ({
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      ...result,
    }));
    const got = runGit(["status"]);
    assert.equal(got.ok, ok, JSON.stringify(result));
    assert.match(got.stderr, stderr);
  }
});

test("parseToplevel: strips exactly one LF, never a CR; no LF or nothing is an error", () => {
  assert.equal(parseToplevel(Buffer.from("C:/a\n")), "C:/a");
  assert.equal(parseToplevel(Buffer.from("/w/repo\r\n")), "/w/repo\r");
  assert.equal(parseToplevel(Buffer.from("/w/repo\n\n")), "/w/repo\n");
  for (const bad of ["C:/a", "\n", ""]) {
    assert.throws(
      () => parseToplevel(Buffer.from(bad)),
      /could not read the repository's top folder/,
      JSON.stringify(bad),
    );
  }
  const noLf = runFake([], {
    "rev-parse --show-toplevel": { stdout: FAKE_TOP },
  });
  assert.equal(noLf.code, 2);
  assert.match(noLf.err, /does not end in a newline/);
  assert.equal(noLf.calls.length, 2);
});

test("parseJournalPath: a relative answer resolves from the toplevel; the framing is parseToplevel's", () => {
  assert.equal(
    parseJournalPath(Buffer.from(".git/eol-convert-journal\n"), FAKE_TOP),
    join(FAKE_TOP, ".git", "eol-convert-journal"),
  );
  const elsewhere = join(root, "gitdir", "eol-convert-journal");
  assert.equal(
    parseJournalPath(Buffer.from(`${elsewhere}\n`), FAKE_TOP),
    elsewhere,
  );
  for (const bad of [".git/j", "\n", ""]) {
    assert.throws(
      () => parseJournalPath(Buffer.from(bad), FAKE_TOP),
      /could not read where the --convert journal goes/,
      JSON.stringify(bad),
    );
  }
  const failed = runFake([], {
    [JOURNAL_ARGS.join(" ")]: { status: 128, stderr: "fatal: x" },
  });
  assert.equal(failed.code, 2);
  assert.match(failed.err, /rev-parse --git-path eol-convert-journal failed/);
});

test("parseJournal: reads what formatJournal writes, drops an unterminated trailing record and refuses every other byte", () => {
  const entries = [
    { path: "a b/c.txt", mode: "100644", oid: OID_A },
    { path: NON_ASCII, mode: "100755", oid: "c".repeat(64) },
  ];
  assert.deepEqual(parseJournal(formatJournal(entries)), entries);
  assert.deepEqual(parseJournal(Buffer.from(JOURNAL_HEADER)), []);
  // A torn last record (no NUL yet) names a file never written: dropped.
  const torn = Buffer.from(`100644 ${OID_A}\ta.tx`);
  assert.deepEqual(
    parseJournal(Buffer.concat([formatJournal(entries), torn])),
    entries,
  );
  assert.deepEqual(
    parseJournal(Buffer.concat([Buffer.from(JOURNAL_HEADER), torn])),
    [],
  );
  const rec = (head, path = "a.txt") => `${head}\t${path}\0`;
  const cases = {
    "bad header": [Buffer.from("eol-convert journal v1\r\n"), /first line/],
    "no header": [Buffer.alloc(0), /first line/],
    "bad mode": [`100664 ${OID_A}`, /unreadable record/],
    "short oid": [`100644 ${OID_A.slice(1)}`, /unreadable record/],
    "upper oid": [`100644 ${OID_A.toUpperCase()}`, /unreadable record/],
    "no tab": [Buffer.from(`${JOURNAL_HEADER}100644 ${OID_A}\0`), /unreadable/],
    "empty path": [rec(`100644 ${OID_A}`, ""), /unreadable record/],
    "empty record": [Buffer.from(`${JOURNAL_HEADER}\0`), /unreadable record/],
    "dotted path": [`100644 ${OID_A}`, /not a path in the tree/, "../x"],
    duplicate: [
      Buffer.from(
        `${JOURNAL_HEADER}${rec(`100644 ${OID_A}`)}${rec(`100755 ${OID_B}`)}`,
      ),
      /two records for a\.txt/,
    ],
    "not UTF-8": [
      Buffer.concat([
        Buffer.from(`${JOURNAL_HEADER}100644 ${OID_A}\t`),
        Buffer.from([0xff, 0]),
      ]),
      /not valid UTF-8/,
    ],
  };
  for (const [name, [input, expected, path]] of Object.entries(cases)) {
    const bytes = Buffer.isBuffer(input)
      ? input
      : input.startsWith("100") && !input.includes("\0")
        ? Buffer.from(`${JOURNAL_HEADER}${rec(input, path)}`)
        : Buffer.from(`${JOURNAL_HEADER}${input}`);
    assert.throws(() => parseJournal(bytes), expected, name);
  }
});

test("journal write failure: each file is left under the unrecorded reason, nothing is added, exit 1", () => {
  const missingFolder = join(root, "no-such-folder", "eol-convert-journal");
  const result = runFake(["--convert"], {
    [JOURNAL_ARGS.join(" ")]: { stdout: `${missingFolder}\n` },
  });
  assert.equal(result.code, 1, result.out);
  assert.ok(
    result.out.includes(
      "1 files left as they are: could not be recorded in the --convert journal before the write:\neol-convert:   a.txt\n",
    ),
    result.out,
  );
  assert.ok(!result.calls.includes(ADD_KEY));
  assert.equal(existsSync(missingFolder), false);
  // One warning names the journal, with the first error (whose own text
  // names the temporary file).
  assert.equal(
    result.err.split("could not write the --convert journal").length - 1,
    1,
    result.err,
  );
  assert.ok(result.err.includes(`journal ${missingFolder} (`), result.err);
  assert.match(
    result.err,
    /could not write the --convert journal .*eol-convert-journal \(ENOENT[^\n]*\); each file it could not record was left as it is/,
  );
});

test("add failure with index refreshes only: the refreshes are listed under their own label", () => {
  write(FAKE_TOP, "a.txt", "a\n");
  try {
    const result = runFake(["--convert"], {
      "ls-files -z --eol -- :/": { stdout: ALL_LF },
      "diff-files --name-only -z -- :/": { stdout: "a.txt\0" },
      [ADD_KEY]: { status: 128, stderr: "fatal: index.lock exists" },
    });
    assert.equal(result.code, 1, result.err);
    assert.ok(
      result.err.includes(
        "eol-convert:   index refreshes (1):\neol-convert:     a.txt\n",
      ),
      result.err,
    );
    assert.doesNotMatch(result.err, /rewritten files/);
  } finally {
    rmSync(join(FAKE_TOP, "a.txt"), { force: true });
  }
});

test("conflicted after the add: an unmerged path gets the conflict note and no cacheinfo line; a deleted one keeps its cacheinfo line", () => {
  const planned = stage0Of(["a.txt", "b.txt"]);
  const convertWith = (after) =>
    runFake(["--convert"], {
      "ls-files -s -z -- :/": [planned, { stdout: listing(after) }],
      "ls-files -z --eol -- :/": [
        { stdout: LEGACY_LISTING },
        { stdout: ALL_LF },
      ],
    });
  const conflicted = convertWith([
    `100644 ${OID_A} 1\ta.txt`,
    `100644 ${"c".repeat(40)} 2\ta.txt`,
    `100644 ${OID_A} 0\tb.txt`,
  ]);
  assert.equal(conflicted.code, 1, conflicted.err);
  assert.ok(
    conflicted.err.includes(
      "1 index entries became conflicted between the plan and git add (another git command); resolve each conflict, then run --convert again:\neol-convert:   a.txt\n",
    ),
    conflicted.err,
  );
  assert.doesNotMatch(conflicted.err, /cacheinfo|,a\.txt/);
  const deleted = convertWith([`100644 ${OID_A} 0\tb.txt`]);
  assert.equal(deleted.code, 1, deleted.err);
  assert.match(
    deleted.err,
    new RegExp(
      `1 index entries changed between the plan and git add[^\\n]*\\neol-convert: {3}100644,${OID_A},a\\.txt\\n`,
    ),
  );
  assert.doesNotMatch(deleted.err, /became conflicted/);
});

test("relativeLocationVars: each census variable in any casing, and a list with one relative entry", () => {
  const census = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
  ];
  for (const name of census) {
    assert.deepEqual(relativeLocationVars({ [name]: "rel/x" }), [name]);
    const lower = name.toLowerCase();
    assert.deepEqual(relativeLocationVars({ [lower]: "../x" }), [lower]);
    assert.deepEqual(relativeLocationVars({ [name]: root }), [], name);
    assert.deepEqual(relativeLocationVars({ [name]: "" }), [], name);
  }
  const alternates = "GIT_ALTERNATE_OBJECT_DIRECTORIES";
  assert.deepEqual(
    relativeLocationVars({ [alternates]: [root, "objs", ""].join(delimiter) }),
    [alternates],
  );
  assert.deepEqual(
    relativeLocationVars({
      [alternates]: [root, "", `"${cQuoted(root)}"`].join(delimiter),
    }),
    [],
  );
  // A quoted entry keeps the delimiter literal; one followed by a relative
  // entry, or one that never closes, is refused.
  const withDelimiter = `${root}${delimiter}more`;
  const quoted = `"${cQuoted(withDelimiter)}"`;
  assert.deepEqual(alternateEntries(quoted), [withDelimiter]);
  assert.deepEqual(relativeLocationVars({ [alternates]: quoted }), []);
  assert.deepEqual(
    relativeLocationVars({
      [alternates]: `"${cQuoted(root)}"${delimiter}objs`,
    }),
    [alternates],
  );
  assert.equal(alternateEntries(`"${cQuoted(root)}`), null);
  assert.deepEqual(
    relativeLocationVars({ [alternates]: `"${cQuoted(root)}` }),
    [alternates],
  );
  assert.deepEqual(
    relativeLocationVars({
      GIT_CEILING_DIRECTORIES: "rel",
      GIT_NAMESPACE: "x",
      PATH: "rel",
    }),
    [],
  );
  const err = [];
  const code = run({
    argv: ["--convert"],
    env: { GIT_DIR: ".git", git_index_file: "idx" },
    spawn: () => {
      throw new Error("no git for a refused env");
    },
    stdout: () => {},
    stderr: (t) => err.push(t),
  });
  assert.equal(code, 2);
  assert.match(
    err.join(""),
    /^eol-convert: GIT_DIR, git_index_file hold a relative path/,
  );
});

test("readBlobs: a missing object is left out only when asked", () => {
  const out = Buffer.from(`${OID_A} missing\n${OID_B} blob 1\nb\n`);
  const blobs = readBlobs(answer(out), [OID_A, OID_B], { missing: true });
  assert.deepEqual([...blobs.keys()], [OID_B]);
  assert.throws(
    () => readBlobs(answer(out), [OID_A, OID_B]),
    /could not read blob/,
  );
});

test("spawn error on the first call: exit 2, could not run git", () => {
  for (const argv of [[], ["--convert"]]) {
    const result = runFake(argv, {
      "rev-parse --is-inside-work-tree": {
        status: null,
        error: new Error("spawn git ENOENT"),
      },
    });
    assert.equal(result.code, 2);
    assert.match(result.err, /could not run git: spawn git ENOENT/);
    assert.equal(result.calls.length, 1);
  }
});

test("childGitEnv: drops the pathspec switches and GIT_CONFIG in any casing, sets GIT_NO_LAZY_FETCH and GIT_NO_REPLACE_OBJECTS", () => {
  assert.deepEqual(
    childGitEnv({
      KEEP: "x",
      git_literal_pathspecs: "1",
      GIT_GLOB_PATHSPECS: "1",
      Git_NoGlob_PathSpecs: "1",
      GIT_ICASE_PATHSPECS: "1",
      git_no_lazy_fetch: "0",
      Git_Config: "elsewhere.gitconfig",
      git_no_replace_objects: "0",
      GIT_CONFIG_PARAMETERS: "'a.b=c'",
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_GLOBAL: "g",
      GIT_CONFIG_SYSTEM: "s",
    }),
    {
      KEEP: "x",
      GIT_CONFIG_PARAMETERS: "'a.b=c'",
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_GLOBAL: "g",
      GIT_CONFIG_SYSTEM: "s",
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
    },
  );
});

test("listing fail-closed: unreadable records, tokens or framing exit 2", () => {
  const cases = {
    "no tab": [listing(["no tab here"]), /unreadable ls-files --eol record/],
    "bad head": [
      listing(["x/lf w/lf attr/\tp"]),
      /unreadable ls-files --eol record/,
    ],
    "head without attr": [
      listing(["i/lf w/lf\tp"]),
      /unreadable ls-files --eol record/,
    ],
    "bad token": [
      listing(["i/lf w/odd attr/\tp"]),
      /unreadable ls-files --eol record for p/,
    ],
    "empty path": [listing(["i/lf w/lf attr/\t"]), /empty path/],
    "empty record": [
      listing(["i/lf w/lf attr/\tp", ""]),
      /record is empty or has an empty path/,
    ],
    "no trailing NUL": [
      Buffer.from("i/lf w/lf attr/\tp"),
      /does not end in NUL/,
    ],
    undecodable: [
      Buffer.concat([
        Buffer.from("i/lf w/crlf attr/\t"),
        Buffer.from([0xff, 0xfe]),
        Buffer.from([0]),
      ]),
      /not valid UTF-8/,
    ],
    empty: [Buffer.alloc(0), /no tracked files listed/],
  };
  for (const [name, [stdout, expected]] of Object.entries(cases)) {
    assert.throws(() => readTextRows(answer(stdout)), expected, name);
    for (const argv of [[], ["--convert"]]) {
      const result = runFake(argv, { "ls-files -z --eol -- :/": { stdout } });
      assert.equal(result.code, 2, `${name} ${argv}`);
      assert.match(result.err, expected);
    }
  }
  const failed = runFake([], {
    "ls-files -z --eol -- :/": { status: 128, stderr: "fatal: broken" },
  });
  assert.equal(failed.code, 2);
  assert.match(failed.err, /ls-files -z --eol -- :\/ failed: fatal: broken/);
  const badTop = runFake([], {
    "rev-parse --show-toplevel": { stdout: Buffer.from([0xff, 10]) },
  });
  assert.equal(badTop.code, 2);
  assert.match(badTop.err, /not valid UTF-8/);
});

test("convert-mode answers fail closed with no write: exit 2", () => {
  const cases = {
    "bad marks tag": [
      { "ls-files -z -v -- :/": { stdout: "Z a.txt\0" } },
      /unreadable ls-files -v record/,
    ],
    "empty marks answer": [
      { "ls-files -z -v -- :/": { stdout: "" } },
      /a\.txt is missing from the ls-files -v answer/,
    ],
    "candidate missing from stages": [
      {
        "ls-files -s -z -- :/": {
          stdout: listing([`100644 ${OID_B} 0\tb.txt`]),
        },
      },
      /a\.txt is missing from the ls-files -s answer/,
    ],
    "two stage-0 records": [
      {
        "ls-files -s -z -- :/": {
          stdout: listing([
            `100644 ${OID_A} 0\ta.txt`,
            `100644 ${OID_B} 0\ta.txt`,
          ]),
        },
      },
      /two stage-0 records for a\.txt/,
    ],
    "failed stages read": [
      { "ls-files -s -z -- :/": { status: 128, stderr: "fatal: index" } },
      /ls-files -s -z -- :\/ failed: fatal: index/,
    ],
    "cat-file trailing bytes": [
      { "cat-file --batch": { stdout: `${OID_A} blob 2\na\n\nextra` } },
      /answered more than it was asked/,
    ],
    "config failure": [
      {
        "config --bool --get core.fileMode": {
          status: 128,
          stderr: "fatal: bad config",
        },
      },
      /config --bool --get core\.fileMode failed: fatal: bad config/,
    ],
    "config odd answer": [
      { "config --bool --get core.fileMode": { stdout: "maybe\n" } },
      /answered maybe for core\.fileMode/,
    ],
    "diff-files failure": [
      {
        "diff-files --name-only -z -- :/": { status: 128, stderr: "fatal: x" },
      },
      /diff-files --name-only -z -- :\/ failed/,
    ],
  };
  for (const [name, [overrides, expected]] of Object.entries(cases)) {
    const result = runFake(["--convert"], overrides);
    assert.equal(result.code, 2, `${name}: ${result.err}`);
    assert.match(result.err, expected, name);
    assert.deepEqual(result.rewrites, [], name);
    assert.ok(!result.calls.includes(ADD_KEY), name);
  }
  // An unset core.fileMode (exit 1, no output) is git's default, true; the
  // rewrite is told so.
  for (const [answer, fileMode] of [
    [{ status: 1 }, true],
    [{ stdout: "false\n" }, false],
  ]) {
    const seen = [];
    const result = runFake(
      ["--convert"],
      {
        "config --bool --get core.fileMode": answer,
        "ls-files -z --eol -- :/": [
          { stdout: LEGACY_LISTING },
          { stdout: ALL_LF },
        ],
      },
      {
        rewrite: (args) => {
          seen.push(args);
          return WRITTEN;
        },
      },
    );
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(
      seen.map((a) => [a.path, a.fileMode, a.mode]),
      [["a.txt", fileMode, "100644"]],
    );
  }
});

test("moved check: a staged mode or oid that differs from the plan is listed, even after a failed add", () => {
  const stagesWith = (record) => ({
    stdout: listing([record, `100644 ${OID_B} 0\tb.txt`]),
  });
  const planned = stagesWith(`100644 ${OID_A} 0\ta.txt`);
  for (const [name, after, addAnswer] of [
    ["mode", `100755 ${OID_A} 0\ta.txt`, { stdout: "" }],
    ["oid", `100644 ${"c".repeat(40)} 0\ta.txt`, { stdout: "" }],
    ["failed add", `100644 ${"c".repeat(40)} 0\ta.txt`, { status: 128 }],
  ]) {
    const result = runFake(["--convert"], {
      "ls-files -s -z -- :/": [planned, stagesWith(after)],
      "ls-files -z --eol -- :/": [
        { stdout: LEGACY_LISTING },
        { stdout: ALL_LF },
      ],
      [ADD_KEY]: addAnswer,
    });
    assert.equal(result.code, 1, name);
    assert.match(
      result.err,
      new RegExp(
        `1 index entries changed between the plan and git add[^\\n]*\\neol-convert: {3}100644,${OID_A},a\\.txt\\n`,
      ),
      name,
    );
  }
});

test("a fake run whose listing afterwards counts other text files exits 1", () => {
  const result = runFake(["--convert"], {
    "ls-files -z --eol -- :/": [
      { stdout: LEGACY_LISTING },
      {
        stdout: listing([
          "i/lf    w/lf    attr/text=auto eol=lf \ta.txt",
          "i/lf    w/lf    attr/text=auto eol=lf \tb.txt",
          "i/lf    w/lf    attr/text=auto eol=lf \tc.txt",
        ]),
      },
    ],
  });
  assert.equal(result.code, 1, result.err);
  assert.deepEqual(result.rewrites, ["a.txt"]);
  assert.match(
    result.err,
    /the listing afterwards holds 3 text files where it held 2/,
  );
});

test("unchecked rows: a present regular file exits 2 naming it; an absent one is a note", () => {
  write(FAKE_TOP, "present.txt", "p\n");
  const present = listing([
    "i/lf    w/      attr/text=auto eol=lf \tpresent.txt",
    "i/lf    w/lf    attr/text=auto eol=lf \tb.txt",
  ]);
  for (const argv of [[], ["--convert"]]) {
    const result = runFake(argv, {
      "ls-files -z --eol -- :/": { stdout: present },
    });
    assert.equal(result.code, 2, `${argv}: ${result.out}`);
    assert.match(
      result.err,
      /could not read 1 tracked files that are in the working tree:\neol-convert: {3}present\.txt\n/,
    );
    assert.equal(result.calls.length, 4);
  }
  const absent = runFake([], {
    "ls-files -z --eol -- :/": {
      stdout: listing([
        "i/lf    w/      attr/text=auto eol=lf \tgone.txt",
        "i/lf    w/lf    attr/text=auto eol=lf \tb.txt",
      ]),
    },
  });
  assert.equal(absent.code, 0, absent.err);
  assert.match(
    absent.out,
    /1 tracked files are not in the working tree and were not checked/,
  );
});

/** A check-attr answer naming no filter, ident or encoding for `paths`. */
function plainAttrs(paths) {
  return {
    stdout: listing(
      paths.flatMap((p) =>
        ["filter", "working-tree-encoding", "ident"].flatMap((name) => [
          p,
          name,
          "unspecified",
        ]),
      ),
    ),
  };
}

test("CRLF in the index with no working file: restore-first note, uncapped, in check and convert; a present one keeps the renormalize hint", () => {
  write(FAKE_TOP, "here.txt", "h\r\n");
  const gone = Array.from({ length: 11 }, (_, i) => `gone${i}.txt`);
  const crlfListing = () => ({
    stdout: listing([
      ...gone.map((p) => `i/crlf  w/      attr/text=auto eol=lf \t${p}`),
      "i/crlf  w/crlf  attr/text=auto eol=lf \there.txt",
      "i/lf    w/lf    attr/text=auto eol=lf \tb.txt",
    ]),
  });
  const restoreFirst = `11 files have CRLF in the index but are missing from the working tree; restore each with \`${CHECKOUT_FORM}\` (or delete it in a commit), then run \`${checkCmd(FAKE_TOP)}\` again:\n${gone.map((p) => `eol-convert:   ${p}\n`).join("")}`;
  const renormalize = `1 files have ${RENORMALIZE_NOTE}\neol-convert:   here.txt\n`;
  try {
    for (const argv of [[], ["--convert"]]) {
      const result = runFake(argv, {
        "ls-files -z --eol -- :/": crlfListing(),
        "ls-files -s -z -- :/": stage0Of([...gone, "here.txt", "b.txt"]),
        "ls-files -z -v -- :/": marksOf([...gone, "here.txt", "b.txt"]),
      });
      assert.equal(result.code, 1, `${argv}: ${result.err}`);
      assert.ok(result.out.includes(restoreFirst), `${argv}: ${result.out}`);
      assert.ok(result.out.includes(renormalize), `${argv}: ${result.out}`);
      assert.match(
        result.out,
        /11 tracked files are not in the working tree and were not checked/,
      );
      assert.deepEqual(result.rewrites, []);
    }
  } finally {
    rmSync(join(FAKE_TOP, "here.txt"), { force: true });
  }
});

test("CRLF in the index lists every path, in check and in convert", () => {
  const paths = Array.from({ length: 12 }, (_, i) => `c${i}.txt`);
  const crlfListing = {
    stdout: listing(
      paths.map((p) => `i/crlf  w/crlf  attr/text=auto eol=lf \t${p}`),
    ),
  };
  for (const argv of [[], ["--convert"]]) {
    const result = runFake(argv, {
      "ls-files -z --eol -- :/": crlfListing,
      "ls-files -s -z -- :/": stage0Of(paths),
    });
    assert.equal(result.code, 1, `${argv}: ${result.err}`);
    assert.doesNotMatch(result.out, /\+\d+ more/);
    for (const p of paths) {
      assert.ok(result.out.includes(`eol-convert:   ${p}\n`), `${argv} ${p}`);
    }
    assert.deepEqual(result.rewrites, []);
  }
});

test("rule test: eol=bogus counts as missing; a bad record a duplicate would hide exits 2", () => {
  const bogus = {
    stdout: listing([
      "i/lf    w/crlf  attr/text=auto eol=bogus \ta.txt",
      "i/lf    w/lf    attr/text=auto eol=lf \tb.txt",
    ]),
  };
  const check = runFake([], { "ls-files -z --eol -- :/": bogus });
  assert.equal(check.code, 1, check.err);
  assert.match(
    check.out,
    /do not set eol=lf for 1 of the 1 files listed above/,
  );
  assert.doesNotMatch(check.out, /convert them with/);
  const convert = runFake(["--convert"], { "ls-files -z --eol -- :/": bogus });
  assert.equal(convert.code, 2, convert.out);
  assert.match(convert.err, /do not set eol=lf for 1 of the 1 files/);
  assert.deepEqual(convert.rewrites, []);

  const hidden = listing([
    "i/lf    w/lf    attr/text=auto eol=lf \ta.txt",
    "i/lf    w/odd   attr/text=auto eol=lf \ta.txt",
  ]);
  const expected = /unreadable ls-files --eol record for a\.txt: i\/lf w\/odd/;
  assert.throws(() => readTextRows(answer(hidden)), expected);
  for (const argv of [[], ["--convert"]]) {
    const result = runFake(argv, {
      "ls-files -z --eol -- :/": { stdout: hidden },
    });
    assert.equal(result.code, 2, `${argv}: ${result.out}`);
    assert.match(result.err, expected);
  }
});

test("refresh read error: a stale-entry file that cannot be read is listed last, exit 1; a readable one refreshes", () => {
  // A function: the fake spawn hands out list answers by shifting them.
  const overrides = () => ({
    "diff-files --name-only -z -- :/": { stdout: "b.txt\0" },
    "check-attr -z --stdin filter working-tree-encoding ident": plainAttrs([
      "a.txt",
      "b.txt",
    ]),
    "cat-file --batch": {
      stdout: `${OID_A} blob 2\na\n\n${OID_B} blob 2\nb\n\n`,
    },
    "ls-files -z --eol -- :/": [{ stdout: LEGACY_LISTING }, { stdout: ALL_LF }],
  });
  const stale = join(FAKE_TOP, "b.txt");
  rmSync(stale, { force: true });
  const unread = runFake(["--convert"], overrides());
  assert.equal(unread.code, 1, unread.err);
  assert.deepEqual(unread.rewrites, ["a.txt"]);
  assert.match(unread.out, /converted 1 files/);
  assert.doesNotMatch(unread.out, /refreshed/);
  assert.ok(
    unread.err.endsWith(
      "eol-convert: could not read 1 files with a stale index entry; they were not refreshed:\neol-convert:   b.txt\n",
    ),
    unread.err,
  );
  // Control: the same run with the file readable refreshes it and exits 0.
  writeFileSync(stale, "b\n");
  try {
    const readable = runFake(["--convert"], overrides());
    assert.equal(readable.code, 0, readable.err);
    assert.match(
      readable.out,
      /1 files were already LF; their index entries were refreshed/,
    );
    assert.equal(readable.err, "");
  } finally {
    rmSync(stale, { force: true });
  }
});

test("hint names the script from the caller's folder; a missing rule prints the rule note instead", () => {
  const result = runFake([], {}, { cwd: join(REPO, "src", "features") });
  assert.equal(result.code, 1, result.err);
  assert.match(
    result.out,
    /convert them with `node \.\.\/\.\.\/scripts\/eol-convert\.mjs --convert`/,
  );
  const fromRoot = runFake(["--help"], {}, { cwd: REPO });
  assert.match(fromRoot.out, /usage: node scripts\/eol-convert\.mjs /);
  const noRule = runFake([], {
    "ls-files -z --eol -- :/": {
      stdout: listing([
        "i/lf    w/crlf  attr/text=auto \ta.txt",
        "i/crlf  w/crlf  attr/text=auto eol=lf \tc.txt",
      ]),
    },
    "ls-files -s -z -- :/": stage0Of(["a.txt", "c.txt"]),
  });
  assert.equal(noRule.code, 1, noRule.err);
  assert.match(
    noRule.out,
    /do not set eol=lf for 1 of the 2 files listed above/,
  );
  assert.doesNotMatch(noRule.out, /convert them with/);
});

test("parsers read well-formed answers", () => {
  const marks = markEntries(Buffer.from("H a\0h b\0S c d\0s e\0M f\0M f\0"));
  assert.deepEqual([...marks.marked], ["b", "c d", "e"]);
  assert.deepEqual([...marks.listed], ["a", "b", "c d", "e", "f"]);
  assert.deepEqual([...markEntries(Buffer.alloc(0)).listed], []);
  const oid = "b".repeat(40);
  const { stage0, unmerged } = stageEntries(
    listing([
      `100755 ${oid} 0\ta b`,
      `100644 ${oid} 1\tc`,
      `100644 ${oid} 2\tc`,
    ]),
  );
  assert.deepEqual([...stage0], [["a b", { mode: "100755", oid }]]);
  assert.deepEqual([...unmerged], ["c"]);
  const filtered = attrFiltered(
    answer(
      listing([
        "a",
        "filter",
        "noop",
        "a",
        "working-tree-encoding",
        "unspecified",
        "a",
        "ident",
        "unspecified",
        "b",
        "filter",
        "unset",
        "b",
        "working-tree-encoding",
        "unspecified",
        "b",
        "ident",
        "unspecified",
        "c",
        "filter",
        "unspecified",
        "c",
        "working-tree-encoding",
        "unspecified",
        "c",
        "ident",
        "set",
      ]),
    ),
    ["a", "b", "c"],
  );
  assert.deepEqual([...filtered], ["a", "c"]);
  const blobs = readBlobs(answer(Buffer.from(`${oid} blob 3\na\nb\n`)), [oid]);
  assert.equal(blobs.get(oid).toString(), "a\nb");

  assert.throws(() => markEntries(Buffer.from("H a")), /does not end in NUL/);
  assert.throws(() => markEntries(Buffer.from("Hx\0")), /unreadable/);
  assert.throws(
    () => stageEntries(Buffer.from("100644 abc 0\ta\0")),
    /unreadable ls-files -s record/,
  );
  assert.throws(
    () => attrFiltered(answer(Buffer.from("a\0filter\0")), ["a"]),
    /answered 2 fields for 1 paths/,
  );
  assert.throws(
    () => readBlobs(answer(Buffer.from(`${oid} missing\n`)), [oid]),
    /could not read blob/,
  );
  assert.throws(
    () => readBlobs(answer(Buffer.from(`${oid} blob 5\nab\n`)), [oid]),
    /could not read blob/,
  );
});

test("lineEndingsOnly: only CRLF pairs may differ", () => {
  const b = (s) => Buffer.from(s);
  assert.equal(lineEndingsOnly(b("a\r\nb\r\n"), b("a\nb\n")), true);
  assert.equal(lineEndingsOnly(b("a\r\nb\n"), b("a\nb\n")), true);
  assert.equal(lineEndingsOnly(b("a\rb\n"), b("ab\n")), false);
  assert.equal(lineEndingsOnly(b("a\r\nb\r\nc"), b("a\nb\n")), false);
  assert.equal(lineEndingsOnly(b(""), b("")), true);
});

test("execBitDiffers: the owner-exec bit against the index mode", () => {
  assert.equal(execBitDiffers("100644", 0o100644), false);
  assert.equal(execBitDiffers("100644", 0o100744), true);
  assert.equal(execBitDiffers("100644", 0o100654), false);
  assert.equal(execBitDiffers("100755", 0o100755), false);
  assert.equal(execBitDiffers("100755", 0o100644), true);
  assert.equal(execBitDiffers("100755", 0o100655), true);
  assert.equal(execBitDiffers("100755", 0o100755n), false);
  assert.equal(execBitDiffers("100644", 0o100666n), false);
});

test("rewriteFile: skips by what the descriptor shows; a failure after the write starts throws its first error", () => {
  const leaf = {
    isFile: () => true,
    isSymbolicLink: () => false,
    dev: 1n,
    ino: 2n,
  };
  const stat = { ...leaf, nlink: 1n, mode: 0o100644n, size: 3n };
  const working = Buffer.from("a\r\n");
  const writes = [];
  const io = (over = {}) => ({
    lstatSync: () => leaf,
    openSync: () => 7,
    fstatSync: () => stat,
    readSync: (_fd, buffer, offset, length, position) =>
      working.copy(
        buffer,
        offset,
        position,
        Math.min(working.length, position + length),
      ),
    writeSync: (_fd, bytes, offset, length) => {
      writes.push(bytes.subarray(offset, offset + length).toString());
      return length;
    },
    ftruncateSync: () => {},
    fsyncSync: () => {},
    closeSync: () => {},
    ...over,
  });
  const args = {
    toplevel: FAKE_TOP,
    path: "x.txt",
    blob: Buffer.from("a\n"),
    mode: "100644",
    fileMode: true,
  };
  assert.equal(rewriteFile(args, io()), WRITTEN);
  assert.deepEqual(writes, ["a\n"]);
  const refuse = (code) => () => {
    throw Object.assign(new Error(code), { code });
  };
  for (const [code, reason] of [
    ["ENOENT", SKIP.unreadable],
    ["EISDIR", SKIP.notFile],
    ["EBUSY", SKIP.unwritable],
    ["EPERM", SKIP.unwritable],
    ["EACCES", SKIP.unwritable],
  ]) {
    assert.equal(rewriteFile(args, io({ openSync: refuse(code) })), reason);
  }
  const fstat = (over) => ({ fstatSync: () => ({ ...stat, ...over }) });
  assert.equal(rewriteFile(args, io(fstat({ nlink: 2n }))), SKIP.hardLinked);
  assert.equal(rewriteFile(args, io(fstat({ ino: 3n }))), SKIP.replaced);
  assert.equal(rewriteFile(args, io(fstat({ dev: 9n }))), SKIP.replaced);
  assert.equal(rewriteFile(args, io(fstat({ mode: 0o100755n }))), SKIP.execBit);
  assert.equal(
    rewriteFile({ ...args, fileMode: false }, io(fstat({ mode: 0o100755n }))),
    WRITTEN,
  );
  assert.equal(
    rewriteFile(args, io(fstat({ isFile: () => false }))),
    SKIP.notFile,
  );
  assert.equal(
    rewriteFile({ ...args, blob: Buffer.from("b\n") }, io()),
    SKIP.differs,
  );
  assert.equal(
    rewriteFile(
      { ...args, path: "d/x.txt" },
      io({
        lstatSync: (_p, opts) =>
          opts ? leaf : { ...leaf, isSymbolicLink: () => true },
      }),
    ),
    SKIP.redirected,
  );
  assert.equal(
    rewriteFile(
      args,
      io({ lstatSync: () => ({ ...leaf, isFile: () => false }) }),
    ),
    SKIP.notFile,
  );

  const writeError = new Error("EIO: write");
  const closeError = new Error("EIO: close");
  const throws = (error) => () => {
    throw error;
  };
  assert.throws(
    () =>
      rewriteFile(
        args,
        io({ writeSync: throws(writeError), closeSync: throws(closeError) }),
      ),
    (err) => err === writeError,
  );
  assert.throws(
    () => rewriteFile(args, io({ closeSync: throws(closeError) })),
    (err) => err === closeError,
  );
  assert.throws(
    () => rewriteFile(args, io({ ftruncateSync: throws(writeError) })),
    (err) => err === writeError,
  );
  // A close failure before any write leaves the file as it was: the skip
  // stands.
  assert.equal(
    rewriteFile(
      args,
      io({ ...fstat({ nlink: 2n }), closeSync: throws(closeError) }),
    ),
    SKIP.hardLinked,
  );
  assert.equal(
    rewriteFile(args, io({ readSync: throws(new Error("EIO: read")) })),
    SKIP.unreadable,
  );

  // A short read: fewer bytes than asked, then the rest, then 0 (EOF). Only
  // the whole file equals the blob.
  const whole = Buffer.from("a\r\nb\r\n");
  const chunks = [1, whole.length - 1, 0];
  const asked = [];
  writes.length = 0;
  assert.equal(
    rewriteFile(
      { ...args, blob: Buffer.from("a\nb\n") },
      io({
        fstatSync: () => ({ ...stat, size: BigInt(whole.length) }),
        readSync: (_fd, buffer, offset, length, position) => {
          const n = chunks.shift();
          asked.push(length);
          return whole.copy(buffer, offset, position, position + n);
        },
      }),
    ),
    WRITTEN,
  );
  assert.ok(asked[0] > 1, "the first read asked for more than it got");
  assert.deepEqual(chunks, []);
  assert.deepEqual(writes, ["a\nb\n"]);
});

test("rename over the open file: the saved file's content survives the rewrite", () => {
  // Measured: Windows refuses to rename over a file this process holds open
  // (EPERM); Linux renames it, and the rewrite lands on the old inode.
  const dir = freshDir("rename-over");
  const target = join(dir, "f.txt");
  const saved = join(dir, "saved.txt");
  writeFileSync(target, "old\r\n");
  writeFileSync(saved, "NEW CONTENT\n");
  let renamed = "ok";
  const outcome = rewriteFile(
    {
      toplevel: dir,
      path: "f.txt",
      blob: Buffer.from("old\n"),
      mode: "100644",
      fileMode: false,
    },
    {
      lstatSync,
      openSync: (path, flags) => {
        const fd = openSync(path, flags);
        try {
          renameSync(saved, path);
        } catch (err) {
          renamed = err.code;
        }
        return fd;
      },
      fstatSync,
      readSync,
      writeSync,
      ftruncateSync,
      fsyncSync,
      closeSync,
    },
  );
  assert.equal(outcome, WRITTEN);
  if (process.platform === "win32") {
    assert.equal(renamed, "EPERM");
    assert.equal(readFileSync(target, "utf8"), "old\n");
    assert.equal(readFileSync(saved, "utf8"), "NEW CONTENT\n");
  } else {
    assert.equal(renamed, "ok");
    assert.equal(readFileSync(target, "utf8"), "NEW CONTENT\n");
  }
});

test("classify: exact buckets, intended rows, the rule and unchecked rows", () => {
  const auto = ["text=auto", "eol=lf"];
  const rows = [
    { path: "lf", index: "lf", worktree: "lf", attrs: auto },
    { path: "crlf", index: "lf", worktree: "crlf", attrs: auto },
    { path: "mixed", index: "lf", worktree: "mixed", attrs: auto },
    { path: "empty", index: "none", worktree: "none", attrs: auto },
    { path: "bin", index: "-text", worktree: "-text", attrs: [] },
    { path: "committed", index: "crlf", worktree: "crlf", attrs: auto },
    { path: "no-index", index: "", worktree: "crlf", attrs: [] },
    { path: "no-rule", index: "lf", worktree: "crlf", attrs: [] },
    { path: "no-eol", index: "lf", worktree: "mixed", attrs: ["text=auto"] },
    { path: "lf-no-rule", index: "lf", worktree: "lf", attrs: [] },
    {
      path: "eol-crlf",
      index: "lf",
      worktree: "crlf",
      attrs: ["text", "eol=crlf"],
    },
    { path: "minus-text", index: "lf", worktree: "crlf", attrs: ["-text"] },
    { path: "binary", index: "lf", worktree: "mixed", attrs: ["binary"] },
    {
      path: "text-false",
      index: "lf",
      worktree: "crlf",
      attrs: ["text=false"],
    },
    { path: "absent", index: "lf", worktree: "", attrs: auto },
    { path: "committed-no-rule", index: "crlf", worktree: "crlf", attrs: [] },
    {
      path: "bogus-eol",
      index: "lf",
      worktree: "crlf",
      attrs: ["text=auto", "eol=bogus"],
    },
    { path: "committed-absent", index: "crlf", worktree: "", attrs: auto },
    {
      path: "intended-crlf-index",
      index: "crlf",
      worktree: "crlf",
      attrs: ["text", "eol=crlf"],
    },
    { path: "nul-worktree", index: "lf", worktree: "-text", attrs: auto },
    { path: "committed-nul", index: "crlf", worktree: "-text", attrs: auto },
    { path: "intended-nul", index: "lf", worktree: "-text", attrs: ["-text"] },
  ];
  assert.deepEqual(classify(rows), {
    text: 20,
    checked: 15,
    unchecked: ["absent", "committed-absent"],
    crlf: ["crlf", "no-rule", "bogus-eol"],
    mixed: ["mixed", "no-eol"],
    committedCrlf: [
      "committed",
      "committed-no-rule",
      "committed-absent",
      "committed-nul",
    ],
    binaryWorktree: ["nul-worktree", "committed-nul"],
    intended: [
      "eol-crlf",
      "minus-text",
      "binary",
      "text-false",
      "intended-crlf-index",
    ],
    ruleMissing: ["no-rule", "no-eol", "committed-no-rule", "bogus-eol"],
  });
});

test("check output: intended rows and unchecked rows are named, exit 0", () => {
  const result = runFake([], {
    "ls-files -z --eol -- :/": {
      stdout: listing([
        "i/lf    w/crlf  attr/text eol=crlf \tx.bat",
        "i/lf    w/      attr/text=auto eol=lf \tgone.txt",
      ]),
    },
  });
  assert.equal(result.code, 0, result.err);
  assert.match(
    result.out,
    /all 1 checked text files are checked out LF, except 1 whose/,
  );
  assert.match(
    result.out,
    /1 tracked files are not in the working tree and were not checked/,
  );
  assert.deepEqual(result.calls, [
    "rev-parse --is-inside-work-tree",
    "rev-parse --show-toplevel",
    JOURNAL_ARGS.join(" "),
    "ls-files -z --eol -- :/",
    STAGE_ARGS.join(" "),
    MARKS_ARGS.join(" "),
  ]);
});

test("shownPath: C0, C1, DEL and bidi controls quote the path", () => {
  const c = (code) => String.fromCharCode(code);
  for (const code of [
    0x0a, 0x09, 0x7f, 0x85, 0x9f, 0x061c, 0x200e, 0x200f, 0x202a, 0x202e,
    0x2066, 0x2069,
  ]) {
    const shown = shownPath(`a${c(code)}b`);
    assert.ok(shown.startsWith('"'), code.toString(16));
    assert.ok(
      [...shown].every(
        (ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) < 0x7f,
      ),
      code.toString(16),
    );
  }
  const accented = `caf${c(0xe9)}/${c(0x65e5)}.txt`;
  assert.equal(shownPath(accented), accented);
  assert.equal(shownPath("plain path"), "plain path");
});

test("pathLines: ten paths then +N more; allPathLines lists every path", () => {
  const twelve = Array.from({ length: 12 }, (_, i) => `p${i}`);
  const lines = pathLines(twelve);
  assert.equal(lines.length, 11);
  assert.equal(lines[10], "  +2 more");
  assert.deepEqual(pathLines(["a\nb", "plain"]), ['  "a\\nb"', "  plain"]);
  assert.equal(allPathLines(twelve).length, 12);
});

test("args: unknown or extra arguments exit 2; --help names exit codes, the cap and the limit", () => {
  const spawn = () => {
    throw new Error("no git for an argument error");
  };
  const quiet = { spawn, stdout: () => {}, stderr: () => {} };
  for (const argv of [["--bogus"], ["--convert", "--convert"], ["x"]]) {
    assert.equal(run({ argv, ...quiet }), 2, argv.join(" "));
  }
  for (const argv of [["--help"], ["-h"]]) {
    const out = [];
    assert.equal(run({ ...quiet, argv, stdout: (t) => out.push(t) }), 0);
    const text = out.join("");
    assert.match(text, /^eol-convert: usage:/);
    assert.match(text, /exit codes: 0 .*; 1 .*CRLF in the index.*; 2 /);
    assert.match(text, /at most 10 paths/);
    assert.match(text, /runs only read commands and never refreshes the index/);
    assert.match(
      text,
      /close editors and other git tools before --convert: like git checkout, it cannot protect/,
    );
  }
});

test("SKIP reasons are the ones the output prints, each listed verbatim in gd-conventions", () => {
  // Whitespace runs collapse: the doc wraps a long reason across lines.
  const doc = readFileSync(
    join(REPO, ".claude", "skills", "gd-conventions", "SKILL.md"),
    "utf8",
  ).replace(/\s+/g, " ");
  for (const reason of Object.values(SKIP)) {
    assert.ok(doc.includes(`- "${reason}"`), reason);
  }
  assert.deepEqual(Object.keys(SKIP).sort(), [
    "differs",
    "execBit",
    "filter",
    "hardLinked",
    "marked",
    "notFile",
    "redirected",
    "replaced",
    "unmerged",
    "unreadable",
    "unrecorded",
    "unwritable",
  ]);
});

test("final verdict: a rewritten file the listing afterwards cannot read is named and the run exits 1", () => {
  const unreadable = listing([
    "i/lf    w/      attr/text=auto eol=lf \ta.txt",
    "i/lf    w/lf    attr/text=auto eol=lf \tb.txt",
  ]);
  const result = runFake(["--convert"], {
    "ls-files -z --eol -- :/": [
      { stdout: LEGACY_LISTING },
      { stdout: unreadable },
    ],
  });
  assert.deepEqual(result.rewrites, ["a.txt"]);
  assert.equal(result.code, 1, result.out + result.err);
  assert.ok(
    result.err.includes(
      "eol-convert: 1 files this run rewrote or refreshed do not read as LF in the listing afterwards:\neol-convert:   a.txt (w/)\n",
    ),
    result.err,
  );
  // The text count is unchanged, so only the verdict check names it.
  assert.doesNotMatch(result.err, /listing afterwards holds/);
  const clean = runFake(["--convert"], {
    "ls-files -z --eol -- :/": [{ stdout: LEGACY_LISTING }, { stdout: ALL_LF }],
  });
  assert.equal(clean.code, 0, clean.err);
  assert.doesNotMatch(clean.err, /do not read as LF/);
});

test("journal temporary file: a hard link at the old fixed name survives byte-identical; a new exclusive sibling carries the journal, and only a file this call created is removed", () => {
  const dir = freshDir("journal-tmp");
  const path = join(dir, "journal");
  const outside = join(dir, "outside.txt");
  writeFileSync(outside, "keep me\n");
  linkSync(outside, `${path}.tmp`);
  const opened = [];
  const io = {
    openSync: (p, flags) => {
      opened.push([p, flags]);
      return openSync(p, flags);
    },
    writeSync,
    fsyncSync,
    closeSync,
    writeFileSync,
    renameSync,
    rmSync,
    platform: "win32",
  };
  const entry = { path: "a.txt", mode: "100644", oid: OID_A };
  journalRecorder(path, io).record(entry);
  assert.equal(readFileSync(outside, "utf8"), "keep me\n");
  assert.equal(readFileSync(`${path}.tmp`, "utf8"), "keep me\n");
  assert.deepEqual(
    parseJournal(readFileSync(path)).map((e) => e.path),
    ["a.txt"],
  );
  const [temporary, flags] = opened[0];
  assert.equal(flags, "wx");
  assert.notEqual(temporary, `${path}.tmp`);
  assert.equal(dirname(temporary), dir);
  assert.equal(existsSync(temporary), false, "renamed away");
  // A failed write removes the file this call created.
  opened.length = 0;
  const failing = {
    ...io,
    writeFileSync: () => {
      throw new Error("EIO: write failed");
    },
  };
  assert.throws(
    () => journalRecorder(join(dir, "j2"), failing).record(entry),
    /EIO: write failed/,
  );
  assert.equal(existsSync(opened[0][0]), false, "its own file removed");
  // A close that also fails after the failed write keeps the write's error.
  const closeFails = {
    ...failing,
    closeSync: (fd) => {
      closeSync(fd);
      throw new Error("EIO: close failed");
    },
  };
  assert.throws(
    () => journalRecorder(join(dir, "j4"), closeFails).record(entry),
    /EIO: write failed/,
  );
  // An exclusive open that finds a file at its name leaves that file alone.
  let planted = null;
  const taken = {
    ...io,
    openSync: (p, flags) => {
      if (flags === "wx") {
        planted = p;
        writeFileSync(p, "theirs");
      }
      return openSync(p, flags);
    },
  };
  assert.throws(
    () => journalRecorder(join(dir, "j3"), taken).record(entry),
    (err) => err.code === "EEXIST",
  );
  assert.equal(readFileSync(planted, "utf8"), "theirs");
});

test("sortUnchecked: a pathState answer it cannot place is unreadable; only a missing path is absent", () => {
  const top = join(root, "sort-top");
  const fail = (code) => Object.assign(new Error(code), { code });
  const lstat = (p) => {
    throw fail(p === join(top, "denied") ? "EACCES" : "ENOENT");
  };
  assert.deepEqual(sortUnchecked(["gone/x.txt", "denied/x.txt"], top, lstat), {
    absent: ["gone/x.txt"],
    notFile: [],
    linked: [],
    unreadable: ["denied/x.txt"],
  });
});

test("withChecks: one pass over the note, so an inserted path holding a placeholder name stays as it is; every occurrence fills", () => {
  const checks = {
    script: "x {journal}/eol-convert.mjs",
    topScript: "{check}.mjs",
    journal: "j {topcheck}",
  };
  assert.equal(
    withChecks("a {check} b {check} c {topcheck} d {journal}", checks),
    "a node 'x {journal}/eol-convert.mjs' b node 'x {journal}/eol-convert.mjs' c node '{check}.mjs' d 'j {topcheck}'",
  );
});

test("shellArg: single quotes for a path a shell would split or expand; a path holding a quote character as it is", () => {
  for (const [given, shown] of [
    ["scripts/eol-convert.mjs", "scripts/eol-convert.mjs"],
    ["C:/x/y-z_1.mjs", "C:/x/y-z_1.mjs"],
    ["C:\\x\\y-z_1.mjs", "'C:\\x\\y-z_1.mjs'"],
    ["a b/x.mjs", "'a b/x.mjs'"],
    ["a&b/x.mjs", "'a&b/x.mjs'"],
    ["a$b/x.mjs", "'a$b/x.mjs'"],
    ["it's here/x.mjs", "it's here/x.mjs"],
    ["it's/x.mjs", "it's/x.mjs"],
    ["it's $x/x.mjs", "it's $x/x.mjs"],
    [
      `a${String.fromCharCode(0x2019)}b c`,
      `a${String.fromCharCode(0x2019)}b c`,
    ],
  ]) {
    assert.equal(shellArg(given), shown, given);
    assert.equal(shellQuoted(given), shown, `test mirror: ${given}`);
    assert.equal(
      quotesByHand(given),
      given.includes("'") || given.includes(String.fromCharCode(0x2019)),
      given,
    );
  }
});

test("both index marks: the skip-worktree note asks for a re-check before git diff, which then names assume-unchanged", () => {
  const repo = legacyRepo("journal-both-marks");
  assert.throws(
    () =>
      runIn(repo, ["--convert"], {
        rewrite: (args) => {
          if (args.path !== "root.txt") return rewriteFile(args);
          args.intent();
          writeFileSync(join(repo, args.path), args.blob.subarray(0, 4));
          throw new Error("EIO: write failed");
        },
        beforeAdd: () => {
          throw new Error("simulated kill");
        },
      }),
    /simulated kill/,
  );
  git(repo, ["update-index", "--skip-worktree", "root.txt"]);
  git(repo, ["update-index", "--assume-unchanged", "root.txt"]);
  assert.match(
    git(repo, ["ls-files", "-v", "--", "root.txt"]),
    /^s root\.txt/,
    "fixture: both marks",
  );
  const recheck = checkCmd(repo);
  const first = cli(repo);
  assert.equal(first.status, 1, first.stderr);
  assert.ok(
    first.stdout.includes(
      `1 files ${markedNote("skip-worktree", recheck)}\n${damagedLines(repo, "root.txt")}`,
    ),
    first.stdout,
  );
  assert.doesNotMatch(first.stdout, /marked assume-unchanged/);
  assertReadOnly(first.stdout);
  git(repo, ["update-index", "--no-skip-worktree", "root.txt"]);
  const next = cli(repo);
  assert.ok(
    next.stdout.includes(
      `1 files ${markedNote("assume-unchanged", recheck)}\n${damagedLines(repo, "root.txt")}`,
    ),
    next.stdout,
  );
  assertReadOnly(next.stdout);
});

test("final listing: an untouched file the final listing cannot read is named and the run exits 1", () => {
  const present = join(FAKE_TOP, "b.txt");
  writeFileSync(present, "b\n");
  try {
    const result = runFake(["--convert"], {
      "ls-files -z --eol -- :/": [
        { stdout: LEGACY_LISTING },
        {
          stdout: listing([
            "i/lf    w/lf    attr/text=auto eol=lf \ta.txt",
            "i/lf    w/      attr/text=auto eol=lf \tb.txt",
          ]),
        },
      ],
    });
    assert.deepEqual(result.rewrites, ["a.txt"]);
    assert.equal(result.code, 1, result.out + result.err);
    assert.ok(
      result.err.includes(
        "eol-convert: could not read 1 tracked files that are in the working tree:\neol-convert:   b.txt\n",
      ),
      result.err,
    );
    assert.doesNotMatch(
      result.err,
      /listing afterwards holds|do not read as LF/,
    );
  } finally {
    rmSync(present, { force: true });
  }
});

test("a script path holding a quote, $ and a space: one quote-it-yourself line before the notes, and no printed command double-quotes the path", () => {
  const scripts = join(root, "it's $x dir", "scripts");
  mkdirSync(scripts, { recursive: true });
  for (const name of [
    "eol-convert.mjs",
    "rust-container.mjs",
    "full-suite.mjs",
  ]) {
    writeFileSync(
      join(scripts, name),
      readFileSync(join(dirname(SCRIPT), name)),
    );
  }
  const copy = join(scripts, "eol-convert.mjs");
  const dir = initRepo("quote-recheck", "false");
  write(dir, "skip.txt", "c1\r\nc2\r\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "files"]);
  write(dir, ".gitattributes", RULE);
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-q", "-m", "rule"]);
  git(dir, ["update-index", "--skip-worktree", "skip.txt"]);
  const result = spawnSync(process.execPath, [copy], {
    cwd: dir,
    encoding: "utf8",
    env: gitEnv,
  });
  const rel = relative(dir, copy).replaceAll("\\", "/");
  assert.equal(checkCmd(dir, copy), `node ${rel}`, "printed as it is");
  assert.equal(result.status, 1, result.stderr);
  const hand = result.stdout.indexOf(`eol-convert: ${HAND_QUOTE_LINE}\n`);
  assert.ok(hand >= 0, result.stdout);
  assert.equal(
    result.stdout.split(HAND_QUOTE_LINE).length - 1,
    1,
    "printed once",
  );
  const note = result.stdout.indexOf(
    `1 files have ${skipNote(`node ${rel}`)}:`,
  );
  assert.ok(note > hand, result.stdout);
  assert.ok(!result.stdout.includes(`"${rel}`), result.stdout);
  // A path with no quote character prints no such line.
  const plain = spawnSync(process.execPath, [SCRIPT], {
    cwd: dir,
    encoding: "utf8",
    env: gitEnv,
  });
  assert.doesNotMatch(plain.stdout, /quote it for your shell/);
});

test("scriptFrom: forward slashes on Windows only; elsewhere a backslash stays", () => {
  const from = join(root, "script-from");
  assert.doesNotMatch(scriptFrom(from, "win32"), /\\/);
  assert.equal(scriptFrom(from, "linux"), relative(from, SCRIPT));
});

test("assertReadOnly: instructions fail it, words inside paths do not", () => {
  assertReadOnly(
    "eol-convert:   deleted-checkouts/git checkout/a.txt (recorded blob 1)\neol-convert: the journal 'C:/deleted-checkouts/git checkout/j' stays until then\n",
  );
  for (const bad of [
    "then delete the journal",
    "restore it with `git checkout -- ':(top,literal)<path>'`",
    "the repository's top folder: `git update-index --no-skip-worktree -- '<path>'`",
    "check it, then delete it",
  ]) {
    assert.throws(() => assertReadOnly(bad), assert.AssertionError, bad);
  }
});
