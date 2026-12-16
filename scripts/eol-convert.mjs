#!/usr/bin/env node
// Lists the tracked text files a tree still has checked out CRLF or mixed (a
// tree checked out before `* text=auto eol=lf` reached its branch), and with
// `--convert` (owner only) rewrites each such file to its index content.
// Check mode runs only read commands and never refreshes the index (never a
// plain `git status`), so agents may run it.
// The convert reads, compares and writes each file through ONE descriptor: it
// writes the stage-0 index blob only when the bytes it just read equal that
// blob apart from CRLF pairs. That byte check is what keeps local edits,
// filters and hidden assume-unchanged edits safe, so it is never skipped. It
// then `git add`s exactly the written paths (clearing the empty-diff modified
// state a byte rewrite leaves) plus files already LF whose index entry is
// stale, which a run stopped before its add leaves behind.
// Close editors and other git tools before --convert: like git checkout, it
// cannot protect a file or index entry that something else changes while it
// runs.
// --convert records each file in a journal in the git folder (fsynced) after
// the byte check passed and before its first write, so an edited file it skips
// is never on record, and at its final listing keeps only the files a failed
// write may have damaged. A process kill cannot lose a record; the folder is
// fsynced after the journal's creating rename except on Windows (where Node
// cannot fsync a folder), so there an OS crash can. Every run reads a journal
// it finds first and lists each record that may still be damaged (intact
// records clear silently) before --convert can refuse. Recovery notes print
// only read-only commands (`git diff`, `git cat-file`) and leave the restore
// to the owner's hands, since a printed checkout or delete can destroy data in
// a state the note did not foresee. A record whose recorded blob is present
// and whose index entry is unchanged blocks --convert until it clears: its
// file matches the recorded blob apart from line endings, or the file's change
// is staged or committed. One whose index entry changed since is listed only
// when its file differs from the recorded blob, and one whose blob is gone is
// always listed; neither blocks, and the next --convert that gets past its
// checks drops them.
// A relative git location variable (GIT_DIR and the like) is refused: both
// discovery commands (`rev-parse --is-inside-work-tree` and `--show-toplevel`)
// run in the caller's folder and every later one at the toplevel.
// Printed recovery commands use `:(top,literal)` pathspecs, which name a
// root-relative path from any folder; a pathspec switch set in the caller's
// shell can change what they match, so it is named before the notes.
// Every git command after `rev-parse --show-toplevel` runs at the toplevel, and
// the listings name the `:/` pathspec: a relative pathspec from a subfolder
// would list that folder alone.
// Writes run without a timeout: on Windows a timeout kills only the
// Git\cmd\git.exe shim, and the real git would keep writing.
// Fails closed: a failed git read, an unreadable record or a path that is not
// UTF-8 is exit 2 before any write, never a clean answer (a journal's torn
// last record is dropped instead: it names a file never written).
// Exit codes: 0 every checked text file is LF; 1 files still CRLF or mixed,
// files left as they are (any skip), files with CRLF in the index, text files
// holding binary content, files an interrupted --convert may have damaged (a
// stale record counts only when its file differs from the recorded content),
// a rewritten file the final listing does not read as LF, or a write or
// refresh problem; 2 refused or could not run, before any write.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import {
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";

import { parseEolListing } from "./rust-container.mjs";

const PREFIX = "eol-convert: ";
const SCRIPT_FILE = fileURLToPath(import.meta.url);
const READ_TIMEOUT_MS = 120_000;
// `cat-file --batch` carries every candidate blob in one answer.
const MAX_BUFFER = 512 * 1024 * 1024;
const MAX_PATHS = 10;
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// git's own text verdict in the `i/` column; `-text` (binary) and an empty
// column (no index content) are not text.
const TEXT_INDEX = new Set(["lf", "crlf", "mixed", "none"]);
const EOL_TOKENS = new Set(["lf", "crlf", "mixed", "none", "-text", ""]);
// The shape of an `ls-files --eol` record's head, checked before the shared
// parser reads it (it drops a duplicate path's later records unread):
// `i/<token> w/<token> attr/<text>`.
const EOL_HEAD = /^i\/(\S*)\s+w\/(\S*)\s+attr\/.*$/;
// The `ls-files -t` tags git documents, lowercase for assume-unchanged (-v).
const MARK_TAGS = new Set([..."HSMRCK?Uhsmrcku"]);
// Attributes under which git does not ask for LF in the working tree.
const INTENDED_ATTRS = new Set(["eol=crlf", "-text", "text=false", "binary"]);
const REGULAR_MODES = new Set(["100644", "100755"]);
const STAGE_HEAD = /^([0-7]{6}) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([0-3])$/;
// Pathspec switches a caller's env can carry: any of them changes what `:/`
// and the add's literal paths name.
const PATHSPEC_ENV = new Set([
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
]);
// Removed from every child's env, then set where a value follows.
const DROPPED_ENV = new Set([
  ...PATHSPEC_ENV,
  "GIT_CONFIG",
  "GIT_NO_LAZY_FETCH",
  "GIT_NO_REPLACE_OBJECTS",
]);
// The path-valued variables of git(1)'s ENVIRONMENT section (git 2.51.1) that
// the commands here read. Left out: GIT_CEILING_DIRECTORIES (git ignores a
// relative entry), GIT_REDIRECT_* (they also take values that are no path).
const LOCATION_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
]);
// A list split on the platform's path delimiter; a C-quoted entry starts with
// a double quote.
const LOCATION_LIST_ENV = new Set(["GIT_ALTERNATE_OBJECT_DIRECTORIES"]);

export const LIST_ARGS = Object.freeze(["ls-files", "-z", "--eol", "--", ":/"]);
export const MARKS_ARGS = Object.freeze(["ls-files", "-z", "-v", "--", ":/"]);
export const STAGE_ARGS = Object.freeze(["ls-files", "-s", "-z", "--", ":/"]);
export const DIFF_FILES_ARGS = Object.freeze([
  "diff-files",
  "--name-only",
  "-z",
  "--",
  ":/",
]);
export const FILEMODE_ARGS = Object.freeze([
  "config",
  "--bool",
  "--get",
  "core.fileMode",
]);
export const ATTR_ARGS = Object.freeze([
  "check-attr",
  "-z",
  "--stdin",
  "filter",
  "working-tree-encoding",
  "ident",
]);
export const BLOB_ARGS = Object.freeze(["cat-file", "--batch"]);
export const JOURNAL_ARGS = Object.freeze([
  "rev-parse",
  "--git-path",
  "eol-convert-journal",
]);
export const JOURNAL_HEADER = "eol-convert journal v1\n";
const JOURNAL_HEAD = /^(100644|100755) ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/;
// --literal-pathspecs: a written path holding `*`, `?`, `[` or a leading `:`
// must name that file only.
export const ADD_ARGS = Object.freeze([
  "--literal-pathspecs",
  "add",
  "--pathspec-from-file=-",
  "--pathspec-file-nul",
]);

/** Why a CRLF or mixed file was left as it is. */
export const SKIP = Object.freeze({
  filter: "a filter, ident or working-tree-encoding attribute applies",
  marked: "marked assume-unchanged or skip-worktree",
  unmerged: "unmerged (no stage-0 index entry)",
  notFile: "not a regular file",
  redirected: "a parent folder is a symbolic link or junction",
  hardLinked:
    "has other hard links, which an in-place rewrite would change too",
  execBit:
    "its executable bit differs from the index (an unstaged mode change)",
  unreadable: "could not be read",
  replaced: "was replaced while it was being opened",
  differs:
    "differs from the index beyond line endings (an edit, or a file added with git add -N): save it with LF line endings",
  unwritable:
    "could not open it for writing (held by another program, or read-only)",
  unrecorded: "could not be recorded in the --convert journal before the write",
});
/** What `rewriteFile` answers when it wrote the blob. */
export const WRITTEN = "written";

const OPEN_SKIPS = Object.freeze({
  ENOENT: SKIP.unreadable,
  ENOTDIR: SKIP.unreadable,
  EISDIR: SKIP.notFile,
  EBUSY: SKIP.unwritable,
  EPERM: SKIP.unwritable,
  EACCES: SKIP.unwritable,
});

// Printed pathspecs carry `:(top,literal)`: `top` names a root-relative path
// from any folder, `literal` keeps `*?[` literal (`--literal-pathspecs` would
// turn the magic itself off).
const COMMITTED_NOTE =
  "CRLF in the index (committed, or staged); --convert cannot fix these: renormalize each in a commit of its own with `git add --renormalize -- ':(top,literal)<path>'`, which stages the whole working file, so commit or stash any other edit to that file first";
// Every other CRLF-in-the-index path gets one of these (see `splitCommitted`):
// each names one condition and the one step for it, then the re-check
// (`{check}` becomes `node <script>` from the caller's folder, `{topcheck}`
// from the top folder), which names the next one; a note never routes through
// another condition, since each changes what a later command does. `git
// update-index` and `git check-attr` take paths from the current folder, not
// pathspecs, so their notes say to run them from the top folder.
const COMMITTED_UNMERGED_NOTE =
  "CRLF in the index but are unmerged; finish the merge (resolve each conflict and commit), then run `{check}` again";
const COMMITTED_LINKED_NOTE =
  "CRLF in the index but a folder on their path is a symbolic link or junction (git refuses a path beyond a symbolic link and follows a junction outside the tree), so no git command is safe for them; replace the link with a real folder, then run `{check}` again";
const COMMITTED_SKIP_NOTE =
  "CRLF in the index but are marked skip-worktree, which hides their edits from git diff and git stash; from the repository's top folder clear the bit with `git update-index --no-skip-worktree -- '<path>'`, then run `{topcheck}` there";
const COMMITTED_ASSUME_NOTE =
  "CRLF in the index but are marked assume-unchanged, which hides their edits from git diff and git stash; from the repository's top folder clear the bit with `git update-index --no-assume-unchanged -- '<path>'`, then run `{topcheck}` there";
const COMMITTED_ABSENT_NOTE =
  "CRLF in the index but are missing from the working tree; restore each with `git checkout -- ':(top,literal)<path>'` (or delete it in a commit), then run `{check}` again";
// A checkout would delete whatever stands in the way (git's create_directories
// unlinks a file where a folder belongs), so obstructions get no checkout.
const COMMITTED_OBSTRUCTED_NOTE =
  "CRLF in the index but something is in the way on their path (a checkout would delete it and everything in it); move it out of the way, then run `{check}` again";
const COMMITTED_BINARY_NOTE =
  "CRLF in the index but their working copy holds binary content (see the binary list), which a renormalize would stage as it is; fix the content first, then run `{check}` again";
// Both causes, since the listing cannot tell them apart: a per-pattern
// `eol=lf` rule elsewhere in the tree looks the same as the root rule. An
// override can also sit in the repository-local info/attributes, which wins.
const RULE_REMEDY =
  "if this branch lacks the `* text=auto eol=lf` line, merge an up-to-date master that carries it; if it has the line, a later .gitattributes line or the repository-local info/attributes file (which takes precedence; `git rev-parse --git-path info/attributes` names it) overrides it for these paths (from the repository's top folder, `git check-attr text eol -- '<path>'` shows what applies), so remove or change that override";
const COMMITTED_RULE_NOTE = `CRLF in the index but the .gitattributes rules in effect do not set eol=lf for them; ${RULE_REMEDY}, then run \`{topcheck}\` there`;
const COMMITTED_OTHER_NOTE =
  "CRLF in the index but are in a state this script does not map; look at each with `git ls-files -s -v --eol -- ':(top,literal)<path>'`, then run `{check}` again";
const BINARY_NOTE =
  "tracked text files hold binary content in the working tree (for example a NUL, or a lone CR such as an interrupted rewrite can leave); compare each with the index (`git diff -- ':(top,literal)<path>'`)";
const CONFLICT_NOTE =
  "index entries became conflicted between the plan and git add (another git command); resolve each conflict, then run --convert again";
// Journal recovery and the in-run damage note print only read-only commands
// and leave every restore to the owner's hands: a printed checkout or
// journal delete has destroyed data in states its note did not foresee. `git
// diff` would compare a stale record with its new index entry, which may hold
// the damage itself, so recorded blobs are shown by their oid.
const RECORDED_BLOB = "`git --no-replace-objects cat-file -p <oid>`";
const STALE_NOTE = `named in the --convert journal have an index entry that changed since the interrupted run and differ from the content that run recorded, so they may be damaged; compare each with its recorded content, ${RECORDED_BLOB}, and restore any damage by hand`;
const STALE_GONE_NOTE =
  "named in the --convert journal may have been damaged by an interrupted --convert, but the content that run recorded is not in the object store, so it cannot be compared; check each file and restore any damage by hand";
// The drop happens only once a --convert gets past its refusals.
const STALE_TAIL = Object.freeze({
  check: "the next --convert that gets past its checks drops these records",
  convert: "they are dropped once this run gets past its checks",
});
const JOURNAL_UNWRITABLE = "could not write the --convert journal";
const BLOCKED_OFFER =
  "first clear each record above that an interrupted --convert may have damaged, as its note says, then run --convert";
const REFUSED_NOTE =
  "--convert refuses until each record above that an interrupted --convert may have damaged clears, as its note says; the journal {journal} stays until then";
// Said after the offer or refusal when advisory records are listed too.
const ADVISORY_TAIL =
  "the records named in the --convert journal above do not block, but inspect each before you run --convert, since the next --convert that gets past its checks drops them";
// Printed once, before the notes, when a printed path holds a quote
// character: no quoting carries one for both POSIX shells and PowerShell.
const HAND_QUOTE_LINE =
  "a path in the commands printed below holds a quote character, so quote it for your shell by hand before you run them";
const DAMAGED_NOTE =
  "failed partway through the rewrite and may be damaged; compare each with `git diff -- ':(top,literal)<path>'`, restore it by hand, then run `{check}` again";
const MOVED_NOTE =
  "index entries changed between the plan and git add (an edit saved meanwhile, or another git command); check each with `git diff --cached -- ':(top,literal)<path>'`, then restore its planned entry with `git update-index --add --cacheinfo '<mode>,<oid>,<path>'`";
// Blocking journal records (recorded blob present, index entry unchanged), by
// what stands at each path: a linked folder or something in the way first,
// then the index marks (they hide edits from `git diff`; `ls-files -v` tags a
// file with both `s`, which takes the skip note first), then `pathState`'s
// file or missing. Each names its condition in words and shows the content.
const INTERRUPTED_NOTES = Object.freeze({
  skip: `may have been damaged by an interrupted --convert, but are marked skip-worktree, which hides their edits from git diff and git stash; clear that mark, then run \`{check}\` again before you use git diff (the next check names any mark still set, then how to restore the file; the content that run was writing is ${RECORDED_BLOB})`,
  assume: `may have been damaged by an interrupted --convert, but are marked assume-unchanged, which hides their edits from git diff and git stash; clear that mark, then run \`{check}\` again before you use git diff (the next check names any mark still set, then how to restore the file; the content that run was writing is ${RECORDED_BLOB})`,
  file: `may have been damaged by an interrupted --convert; compare each with \`git diff -- ':(top,literal)<path>'\` or with the content that run was writing, ${RECORDED_BLOB}, restore it by hand, and run \`{check}\` again; each record clears once its file matches the content that run recorded (apart from line endings), or once the file's change is staged or committed; until then --convert refuses`,
  missing: `may have been damaged by an interrupted --convert and are missing from the working tree; the content that run was writing is ${RECORDED_BLOB}; put each file back by hand, then run \`{check}\` again; each record clears once its file matches the content that run recorded (apart from line endings), or once the file's change is staged or committed; until then --convert refuses`,
  obstructed: `may have been damaged by an interrupted --convert, but something is in the way on their path; move it out of the way by hand, then restore each file from the content that run was writing, ${RECORDED_BLOB}, and run \`{check}\` again`,
  linked: `may have been damaged by an interrupted --convert, but a folder on their path is a symbolic link or junction; replace the link with a real folder, then restore each file from the content that run was writing, ${RECORDED_BLOB}, and run \`{check}\` again`,
  unknown: `may have been damaged by an interrupted --convert, but their path could not be read; the content that run was writing is ${RECORDED_BLOB}; check and restore each file by hand, then run \`{check}\` again`,
});
// Measured: GIT_LITERAL_PATHSPECS turns the printed `:(top,literal)` magic
// off and GIT_ICASE_PATHSPECS widens it to case variants.
const PATHSPEC_WARNING = Object.freeze({
  one: "is set in this shell and can change what the printed pathspecs match; unset it before running them",
  many: "are set in this shell and can change what the printed pathspecs match; unset them before running them",
});

/** This script's path from `cwd` as a caller types it: forward slashes on
 *  Windows; elsewhere a backslash is a filename character and stays. */
export function scriptFrom(cwd, platform = process.platform) {
  const path = relative(cwd, SCRIPT_FILE);
  return platform === "win32" ? path.replaceAll("\\", "/") : path;
}

// PowerShell also ends a single-quoted string at the curly single quotes.
const SINGLE_QUOTES = new RegExp(
  `['${String.fromCharCode(0x2018)}-${String.fromCharCode(0x201b)}]`,
);

/** `text` as one shell argument: as it is when it holds only letters,
 *  digits and `._/:-` (Git Bash drops an unquoted backslash); else
 *  single-quoted, which keeps a space, `&` and `$` literal in bash and
 *  PowerShell 5.1 and 7 (measured). A text holding a quote character
 *  (`quotesByHand`) is returned as it is, never double-quoted (a `$` would
 *  expand), and the run prints HAND_QUOTE_LINE before it. cmd is not a target
 *  for such paths: it keeps single quotes and splits at `&`. */
export function shellArg(text) {
  if (!/[^A-Za-z0-9._/:-]/.test(text)) return text;
  return quotesByHand(text) ? text : `'${text}'`;
}

/** Whether `text` holds a quote character that no single quoting carries for
 *  both POSIX shells and PowerShell. */
export function quotesByHand(text) {
  return SINGLE_QUOTES.test(text);
}

function usage(script) {
  return [
    `usage: node ${shellArg(script)} [--convert | --help]`,
    "  (no flag)  list tracked text files checked out CRLF or mixed; runs only read commands and never refreshes the index",
    "  --convert  owner only: rewrite each such file to its index content (LF) when they differ only in line endings, then git add exactly those files (and files already LF whose index entry is stale)",
    "  close editors and other git tools before --convert: like git checkout, it cannot protect a file or index entry that something else changes while it runs",
    "  exit codes: 0 every checked text file is LF; 1 files still CRLF or mixed, files left as they are (any skip), files with CRLF in the index, text files holding binary content, files an interrupted --convert may have damaged (a stale record counts only when its file differs from the recorded content), a rewritten file the final listing does not read as LF, or a write or refresh problem; 2 refused or could not run, before any write",
    "  --convert keeps a journal in the git folder, recording each file right before it rewrites it; after an interrupted run, every run first lists each record that may still be damaged (intact records clear silently), printing only read-only commands (git diff, git cat-file) and leaving the restore to you; a file the interruption may have damaged blocks --convert until it matches the content the run recorded (apart from line endings) or its change is staged or committed; a record whose index entry changed since, or whose recorded content is no longer in the object store, is advisory and is dropped once a --convert gets past its checks",
    "  GIT_DIR and the other git location variables must hold an absolute path (or be unset)",
    `  lists of files left as they are show at most ${MAX_PATHS} paths, then +N more; lists of files that need your action show every path`,
  ];
}

/** The rule's summary line, followed by every path it names. */
function ruleNote(missing, listed) {
  return `the .gitattributes rules in effect do not set eol=lf for ${missing.length} of the ${listed} files listed above; ${RULE_REMEDY}, then convert:`;
}

/** A copy of `env` for every git child, its names matched in any casing
 *  (a Windows env can carry any): no pathspec switch, no `GIT_CONFIG` (it
 *  redirects `git config` alone, so the core.fileMode read would miss the
 *  repo's), no lazy fetch from a promisor remote, and no replace refs (a
 *  replaced stage-0 blob would read as another file's content). Variables
 *  that every git command reads alike, `GIT_CONFIG_PARAMETERS` among them,
 *  stay. */
export function childGitEnv(env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (DROPPED_ENV.has(name.toUpperCase())) continue;
    out[name] = value;
  }
  out.GIT_NO_LAZY_FETCH = "1";
  out.GIT_NO_REPLACE_OBJECTS = "1";
  return out;
}

/** The names, as `env` spells them and matched in any casing as
 *  `childGitEnv` matches, of the git location variables holding a non-empty
 *  value that is not an absolute path (for a list, any non-empty entry). */
export function relativeLocationVars(env) {
  const names = [];
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (!LOCATION_ENV.has(upper) || typeof value !== "string" || value === "")
      continue;
    const entries = LOCATION_LIST_ENV.has(upper)
      ? alternateEntries(value)
      : [value];
    if (
      entries === null ||
      entries.some((entry) => entry !== "" && !isAbsolute(entry))
    )
      names.push(name);
  }
  return names;
}

const C_ESCAPES = Object.freeze({
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  '"': '"',
  "\\": "\\",
});

/** `GIT_ALTERNATE_OBJECT_DIRECTORIES`' entries as git documents them: split on
 *  the platform's path delimiter, an entry that begins with `"` being a
 *  C-style quoted path (backslash escapes, the delimiter literal inside it).
 *  Null for a quoted entry that does not close, holds an escape git does not
 *  know, or is followed by anything but the delimiter (refused, fail
 *  closed). */
export function alternateEntries(value) {
  const entries = [];
  let at = 0;
  while (at <= value.length) {
    if (value[at] !== '"') {
      const end = value.indexOf(delimiter, at);
      entries.push(value.slice(at, end === -1 ? value.length : end));
      if (end === -1) break;
      at = end + 1;
      continue;
    }
    let path = "";
    let i = at + 1;
    for (;;) {
      if (i >= value.length) return null;
      const c = value[i];
      if (c === '"') break;
      if (c !== "\\") {
        path += c;
        i += 1;
        continue;
      }
      const next = value[i + 1] ?? "";
      const octal = /^[0-3][0-7]{2}/.exec(value.slice(i + 1, i + 4));
      if (octal !== null) {
        path += String.fromCharCode(Number.parseInt(octal[0], 8));
        i += 4;
      } else if (Object.hasOwn(C_ESCAPES, next)) {
        path += C_ESCAPES[next];
        i += 2;
      } else return null;
    }
    entries.push(path);
    at = i + 1;
    if (at === value.length) break;
    if (value[at] !== delimiter) return null;
    at += 1;
  }
  return entries;
}

/** The pathspec switches set (non-empty) in `env`, as `env` spells them. */
export function pathspecVars(env) {
  return Object.entries(env)
    .filter(
      ([name, value]) =>
        PATHSPEC_ENV.has(name.toUpperCase()) &&
        typeof value === "string" &&
        value !== "",
    )
    .map(([name]) => name);
}

/** The toplevel from `git rev-parse --show-toplevel`'s stdout: exactly one
 *  trailing LF stripped, never a CR (a POSIX folder name can end in one).
 *  Throws on an answer without that LF, an empty one or one that is not
 *  UTF-8. */
export function parseToplevel(stdoutBuffer) {
  return gitLine(
    stdoutBuffer,
    "could not read the repository's top folder",
    "rev-parse --show-toplevel",
  );
}

/** The journal's path from `git rev-parse --git-path`'s stdout, framed as
 *  `parseToplevel` frames its answer; a relative answer names a path from
 *  `toplevel`, where the read runs. */
export function parseJournalPath(stdoutBuffer, toplevel) {
  return resolve(
    toplevel,
    gitLine(
      stdoutBuffer,
      "could not read where the --convert journal goes",
      "rev-parse --git-path",
    ),
  );
}

function gitLine(stdoutBuffer, what, args) {
  if (stdoutBuffer.length === 0 || stdoutBuffer.at(-1) !== 10) {
    throw new Error(`${what}: git's answer does not end in a newline`);
  }
  const line = decodePath(stdoutBuffer.subarray(0, -1), args);
  if (line === "") throw new Error(`${what}: git answered nothing`);
  return line;
}

/** `(args, { timeout, input }) -> { ok, status, stdout: Buffer, stderr }`
 *  running git in `cwd` without a shell; a spawn error, timeout, signal or
 *  non-zero exit (a null status included) is `ok: false`, with the cause in
 *  `stderr`. */
export function gitRunner(cwd, env = process.env, spawn = spawnSync) {
  const childEnv = childGitEnv(env);
  return (args, { timeout, input } = {}) => {
    const result = spawn("git", [...args], {
      cwd,
      env: childEnv,
      maxBuffer: MAX_BUFFER,
      shell: false,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      ...(input === undefined ? {} : { input }),
      ...(timeout === undefined ? {} : { timeout }),
    });
    const gitStderr = result.stderr ? result.stderr.toString("utf8") : "";
    let stderr = gitStderr;
    if (result.error) stderr = `${result.error.message}\n${gitStderr}`;
    else if (result.signal)
      stderr = `git ended on ${result.signal}\n${gitStderr}`;
    return {
      ok: !result.error && !result.signal && result.status === 0,
      status: result.status ?? null,
      stdout: result.stdout ?? Buffer.alloc(0),
      stderr,
    };
  };
}

function firstLine(text) {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? "(no message)"
  );
}

function failed(args, result) {
  return new Error(`git ${args.join(" ")} failed: ${firstLine(result.stderr)}`);
}

/** stdout of a read that must succeed; throws otherwise. */
function readOk(read, args, input) {
  const result = read(args, input);
  if (!result.ok) throw failed(args, result);
  return result.stdout;
}

/** The NUL-terminated records of `buffer`; an answer that does not end in
 *  NUL may be cut short, so it throws. */
function nulRecords(buffer, what) {
  if (buffer.length === 0) return [];
  if (buffer[buffer.length - 1] !== 0) {
    throw new Error(
      `the ${what} answer does not end in NUL; it may be cut short`,
    );
  }
  const records = [];
  let start = 0;
  while (start < buffer.length) {
    const end = buffer.indexOf(0, start);
    records.push(buffer.subarray(start, end));
    start = end + 1;
  }
  return records;
}

function decodePath(bytes, what) {
  try {
    return DECODER.decode(bytes);
  } catch {
    throw new Error(`a path in the ${what} answer is not valid UTF-8`);
  }
}

const shownRecord = (record) => shownPath(record.toString("utf8"));

/** Every row of the whole-tree listing; throws, with the message the CLI
 *  prints, on a failed read, an empty or malformed record, a token it cannot
 *  read, an answer not ending in NUL, a path that is not UTF-8 (its row could
 *  be a CRLF file) or an empty listing. */
export function readTextRows(runGit, args = LIST_ARGS) {
  const result = runGit(args, { timeout: READ_TIMEOUT_MS });
  if (!result.ok) throw failed(args, result);
  if (result.stdout.length === 0) throw new Error("no tracked files listed");
  for (const record of nulRecords(result.stdout, "ls-files --eol")) {
    const tab = record.indexOf(9);
    const head = tab === -1 ? "" : record.subarray(0, tab).toString("utf8");
    if (record.length === 0 || tab === record.length - 1) {
      throw new Error(
        `an ls-files --eol record is empty or has an empty path: ${shownRecord(record)}`,
      );
    }
    const tokens = EOL_HEAD.exec(head);
    if (tokens === null) {
      throw new Error(
        `unreadable ls-files --eol record: ${shownRecord(record)}`,
      );
    }
    if (!EOL_TOKENS.has(tokens[1]) || !EOL_TOKENS.has(tokens[2])) {
      throw new Error(
        `unreadable ls-files --eol record for ${shownRecord(record.subarray(tab + 1))}: ${shownPath(`i/${tokens[1]} w/${tokens[2]}`)}`,
      );
    }
  }
  const undecodable = new Set();
  const rows = parseEolListing(result.stdout, undecodable);
  if (undecodable.size > 0) {
    throw new Error(
      `${undecodable.size} tracked paths are not valid UTF-8, so their line endings cannot be read`,
    );
  }
  if (rows.length === 0) throw new Error("no tracked files listed");
  return rows;
}

const intendedRow = (row) => row.attrs.some((a) => INTENDED_ATTRS.has(a));

/**
 * Buckets the text rows, reading the index column first. A row whose attrs
 * ask for no LF (`eol=crlf`, `-text`, `text=false`, `binary`) is `intended`
 * when not LF, and no offender. Any other CRLF index blob (`i/crlf`,
 * `i/mixed`) is CRLF in the index whatever the worktree holds, nothing
 * included: `text=auto` keeps it as is, so only a renormalizing commit
 * changes it. A row with no working-tree verdict is also `unchecked`, never
 * counted as LF. A text row (not intended) whose working copy git reads as
 * binary (`w/-text`; git also weighs nonprintable bytes, for example a NUL,
 * or a lone CR such as an interrupted rewrite can leave) is
 * `binaryWorktree`: not checked, never a candidate. `ruleMissing` holds the
 * offenders whose attrs do not carry exactly `eol=lf` (git ignores a value it
 * does not know).
 */
export function classify(rows) {
  const out = {
    text: 0,
    checked: 0,
    unchecked: [],
    crlf: [],
    mixed: [],
    committedCrlf: [],
    binaryWorktree: [],
    intended: [],
    ruleMissing: [],
  };
  const offender = (bucket, row) => {
    bucket.push(row.path);
    if (!row.attrs.includes("eol=lf")) out.ruleMissing.push(row.path);
  };
  for (const row of rows) {
    if (!TEXT_INDEX.has(row.index)) continue;
    out.text += 1;
    const intended = intendedRow(row);
    const committed =
      !intended && (row.index === "crlf" || row.index === "mixed");
    if (committed) offender(out.committedCrlf, row);
    if (row.worktree === "") {
      out.unchecked.push(row.path);
      continue;
    }
    if (row.worktree === "-text") {
      if (!intended) out.binaryWorktree.push(row.path);
      continue;
    }
    out.checked += 1;
    const notLf = row.worktree === "crlf" || row.worktree === "mixed";
    if (intended) {
      if (notLf) out.intended.push(row.path);
    } else if (!committed && notLf) {
      offender(row.worktree === "crlf" ? out.crlf : out.mixed, row);
    }
  }
  return out;
}

/** `{ listed: Set, marked: Set, tags: Map }` from `git ls-files -z -v`: every
 *  listed path, those marked assume-unchanged (a lowercase tag) or
 *  skip-worktree (`S`, or `s` with both marks), and each path's tag; throws
 *  on a record or tag it cannot read. */
export function markEntries(stdoutBuffer) {
  const listed = new Set();
  const marked = new Set();
  const tags = new Map();
  for (const record of nulRecords(stdoutBuffer, "ls-files -v")) {
    const tag = String.fromCharCode(record[0] ?? 0);
    if (record.length < 3 || record[1] !== 32 || !MARK_TAGS.has(tag)) {
      throw new Error(`unreadable ls-files -v record: ${shownRecord(record)}`);
    }
    const path = decodePath(record.subarray(2), "ls-files -v");
    listed.add(path);
    if (tag === "S" || (tag >= "a" && tag <= "z")) marked.add(path);
    tags.set(path, tag);
  }
  return { listed, marked, tags };
}

/** `{ stage0: Map(path -> { mode, oid }), unmerged: Set(path) }` from
 *  `git ls-files -s -z`; throws on a record it cannot read and on two stage-0
 *  records for one path. */
export function stageEntries(stdoutBuffer) {
  const stage0 = new Map();
  const unmerged = new Set();
  for (const record of nulRecords(stdoutBuffer, "ls-files -s")) {
    const tab = record.indexOf(9);
    const head =
      tab === -1
        ? null
        : STAGE_HEAD.exec(record.subarray(0, tab).toString("utf8"));
    if (head === null || tab === record.length - 1) {
      throw new Error(`unreadable ls-files -s record: ${shownRecord(record)}`);
    }
    const path = decodePath(record.subarray(tab + 1), "ls-files -s");
    if (head[3] !== "0") unmerged.add(path);
    else if (stage0.has(path)) {
      throw new Error(
        `the ls-files -s answer holds two stage-0 records for ${shownPath(path)}`,
      );
    } else stage0.set(path, { mode: head[1], oid: head[2] });
  }
  return { stage0, unmerged };
}

/** The paths among `paths` that a filter, ident or working-tree-encoding
 *  attribute applies to, read through `git check-attr`; throws on an answer
 *  that does not pair up with the question. */
export function attrFiltered(read, paths) {
  const filtered = new Set();
  if (paths.length === 0) return filtered;
  const input = Buffer.from(paths.map((p) => `${p}\0`).join(""));
  const fields = nulRecords(readOk(read, ATTR_ARGS, input), "check-attr");
  const names = ATTR_ARGS.slice(3);
  if (fields.length !== paths.length * names.length * 3) {
    throw new Error(
      `git check-attr answered ${fields.length} fields for ${paths.length} paths`,
    );
  }
  let at = 0;
  for (const path of paths) {
    for (const name of names) {
      const [p, attr, value] = fields
        .slice(at, at + 3)
        .map((field) => decodePath(field, "check-attr"));
      at += 3;
      if (p !== path || attr !== name) {
        throw new Error(
          `git check-attr answered ${shownPath(`${p} ${attr}`)} for ${shownPath(`${path} ${name}`)}`,
        );
      }
      if (value !== "unspecified" && value !== "unset") filtered.add(path);
    }
  }
  return filtered;
}

/** `Map(oid -> Buffer)` of each blob, read through one `git cat-file --batch`;
 *  throws on an answer it cannot read, and on a missing object unless
 *  `missing` is set (that oid is then left out of the map). */
export function readBlobs(read, oids, { missing = false } = {}) {
  const blobs = new Map();
  const unique = [...new Set(oids)];
  if (unique.length === 0) return blobs;
  const out = readOk(
    read,
    BLOB_ARGS,
    Buffer.from(unique.map((o) => `${o}\n`).join("")),
  );
  let at = 0;
  for (const oid of unique) {
    const newline = out.indexOf(10, at);
    const header =
      newline === -1 ? "" : out.subarray(at, newline).toString("utf8");
    if (missing && header === `${oid} missing`) {
      at = newline + 1;
      continue;
    }
    const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    const size = match === null ? -1 : Number(match[2]);
    const end = newline + 1 + size;
    if (
      match === null ||
      match[1] !== oid ||
      end >= out.length ||
      out[end] !== 10
    ) {
      throw new Error(
        `git cat-file could not read blob ${oid}: ${shownPath(header)}`,
      );
    }
    blobs.set(oid, out.subarray(newline + 1, end));
    at = end + 1;
  }
  if (at !== out.length)
    throw new Error("git cat-file answered more than it was asked");
  return blobs;
}

/** Whether `working`, with every CRLF pair made LF, is byte-identical to
 *  `blob`. */
export function lineEndingsOnly(working, blob) {
  const lf = Buffer.allocUnsafe(working.length);
  let n = 0;
  for (let i = 0; i < working.length; i++) {
    if (working[i] === 13 && working[i + 1] === 10) continue;
    lf[n++] = working[i];
  }
  return n === blob.length && lf.subarray(0, n).equals(blob);
}

/** Whether a file's owner-exec bit (`statMode & 0o100`) disagrees with its
 *  index mode, which git stages as a mode change under core.fileMode. */
export function execBitDiffers(indexMode, statMode) {
  return (indexMode === "100755") !== ((Number(statMode) & 0o100) !== 0);
}

/** Whether a folder between `toplevel` and `path` is a symbolic link or
 *  junction, through which a write would land outside the tree. Throws what
 *  `lstat` throws. */
export function redirectedParent(toplevel, path, lstat = lstatSync) {
  let at = toplevel;
  for (const part of path.split("/").slice(0, -1)) {
    at = join(at, part);
    if (lstat(at).isSymbolicLink()) return true;
  }
  return false;
}

/**
 * What stands at `path` (root-relative), walking its components with `lstat`:
 * `{ state, at }`, `at` the component that decided it. `file` (every ancestor
 * a real folder, the leaf a regular file); `missing` (the leaf is absent, and
 * every ancestor that exists is a real folder); `linked` (an ancestor is a
 * symbolic link or junction); `obstructed` (an ancestor exists and is not a
 * folder); `notFile` (the leaf exists and is not a regular file); `unknown`
 * (any other lstat failure). Every recovery note routes through it, since a
 * checkout deletes whatever is `obstructed` or `notFile`.
 */
export function pathState(toplevel, path, lstat = lstatSync) {
  const parts = path.split("/");
  let at = toplevel;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const shown = parts.slice(0, i + 1).join("/");
    let stat;
    try {
      stat = lstat(at);
    } catch (err) {
      return err?.code === "ENOENT"
        ? { state: "missing", at: shown }
        : { state: "unknown", at: shown };
    }
    const leaf = i === parts.length - 1;
    if (stat.isSymbolicLink() && !leaf) return { state: "linked", at: shown };
    if (leaf) return { state: stat.isFile() ? "file" : "notFile", at: shown };
    if (!stat.isDirectory()) return { state: "obstructed", at: shown };
  }
  return { state: "unknown", at: path };
}

const journalRecord = ({ path, mode, oid }) =>
  Buffer.from(`${mode} ${oid}\t${path}\0`);

/** The journal's bytes for `entries` (`{ path, mode, oid }`). */
export function formatJournal(entries) {
  return Buffer.concat([
    Buffer.from(JOURNAL_HEADER),
    ...entries.map(journalRecord),
  ]);
}

/** The `{ path, mode, oid }` entries of a journal's bytes; throws, naming what
 *  is wrong, on any byte `formatJournal` would not write: another header, a
 *  record it cannot read, an empty, non-UTF-8 or non-root-relative path or a
 *  duplicate path. Bytes after the last NUL are dropped: a record is appended
 *  before its file's first write, so a torn one names a file never written. */
export function parseJournal(bytes) {
  const header = Buffer.from(JOURNAL_HEADER);
  if (!bytes.subarray(0, header.length).equals(header)) {
    throw new Error("its first line is not `eol-convert journal v1`");
  }
  const body = bytes.subarray(header.length, bytes.lastIndexOf(0) + 1);
  const entries = [];
  const seen = new Set();
  for (const record of nulRecords(body, "journal")) {
    const tab = record.indexOf(9);
    const head =
      tab === -1
        ? null
        : JOURNAL_HEAD.exec(record.subarray(0, tab).toString("utf8"));
    if (head === null || tab === record.length - 1) {
      throw new Error(`unreadable record: ${shownRecord(record)}`);
    }
    let path;
    try {
      path = DECODER.decode(record.subarray(tab + 1));
    } catch {
      throw new Error(`a path is not valid UTF-8: ${shownRecord(record)}`);
    }
    if (path.split("/").some((p) => p === "" || p === "." || p === "..")) {
      throw new Error(`not a path in the tree: ${shownPath(path)}`);
    }
    if (seen.has(path)) throw new Error(`two records for ${shownPath(path)}`);
    seen.add(path);
    entries.push({ path, mode: head[1], oid: head[2] });
  }
  return entries;
}

/** Whether a journal entry's working file (`found`, its `pathState`) equals
 *  its planned blob apart from CRLF pairs; anything but a readable `file`, or
 *  a missing blob, answers false (possibly damaged). */
function journalIntact({ path }, blob, toplevel, found) {
  if (blob === undefined || found.state !== "file") return false;
  try {
    return lineEndingsOnly(readFileSync(join(toplevel, path)), blob);
  } catch {
    return false;
  }
}

/** `{ path, entries, damaged, advisory, stages }`: where the journal goes, its
 *  entries (null when there is none), the `{ path, oid, state, at }` entries
 *  an interrupted run may have damaged (`state` is `recovery()`'s route, which
 *  picks the note), the advisory `{ path, oid, gone }` entries, and the
 *  `stageEntries` it read (null when it read none). A record is advisory when
 *  its recorded blob is gone (`gone`: nothing can compare it) or its path is
 *  unmerged or its stage-0 entry is gone or other than the record's (stale):
 *  it never blocks, and a stale file still equal to its blob is no damage and
 *  is not listed. Reads only; throws on a failed read or a journal it cannot
 *  read. */
function readJournal(read, toplevel) {
  const path = parseJournalPath(readOk(read, JOURNAL_ARGS), toplevel);
  const none = { path, entries: null, damaged: [], advisory: [], stages: null };
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    if (err?.code === "ENOENT") return none;
    throw new Error(
      `could not read the --convert journal ${shownPath(path)}: ${err.message}`,
    );
  }
  let entries;
  try {
    entries = parseJournal(bytes);
  } catch (err) {
    throw new Error(
      `the --convert journal ${shownPath(path)} is not one this script wrote (${err.message}); check the working tree with \`git status\` and \`git diff\`, then move the journal aside (keep it: it may name damaged files) so --convert can run`,
    );
  }
  if (entries.length === 0) return { ...none, entries };
  const stages = stageEntries(readOk(read, STAGE_ARGS));
  const { tags } = markEntries(readOk(read, MARKS_ARGS));
  const blobs = readBlobs(
    read,
    entries.map((entry) => entry.oid),
    { missing: true },
  );
  const damaged = [];
  const advisory = [];
  for (const entry of entries) {
    const found = {
      ...pathState(toplevel, entry.path),
      path: entry.path,
      oid: entry.oid,
    };
    if (journalIntact(entry, blobs.get(entry.oid), toplevel, found)) continue;
    const now = stages.stage0.get(entry.path);
    const gone = !blobs.has(entry.oid);
    if (
      gone ||
      stages.unmerged.has(entry.path) ||
      now === undefined ||
      now.mode !== entry.mode ||
      now.oid !== entry.oid
    ) {
      advisory.push({ path: entry.path, oid: entry.oid, gone });
    } else damaged.push({ path: entry.path, ...found, state: recovery(found) });
  }
  // The route `interruptedNote` takes for a damaged record (see
  // INTERRUPTED_NOTES for the order and why).
  function recovery(found) {
    const tag = tags.get(found.path);
    if (["linked", "obstructed", "notFile", "unknown"].includes(found.state))
      return found.state;
    if (tag === "S" || tag === "s") return "skip";
    if (tag === "h") return "assume";
    return found.state;
  }
  return { path, entries, damaged, advisory, stages };
}

const JOURNAL_IO = Object.freeze({
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  writeFileSync,
  renameSync,
  rmSync,
  platform: process.platform,
});

/** Replaces the journal with `entries` through a renamed temporary file, or
 *  deletes it when there are none; throws what the file system throws. */
function writeJournal(path, entries) {
  if (entries.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  replaceJournal(path, entries);
}

/** Replaces the journal with its header and `entries` (none allowed) through
 *  a flushed temporary file renamed over it, then fsyncs the folder so the
 *  rename survives an OS crash; not on Windows, where Node cannot fsync a
 *  folder (EPERM, measured on Node 24). The temporary file is a new sibling
 *  created exclusively (`wx`), so a file or hard link already standing at
 *  any name is never written through, and only a file this call created is
 *  removed on failure. */
function replaceJournal(path, entries, io = JOURNAL_IO) {
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let created = false;
  try {
    const fd = io.openSync(temporary, "wx");
    created = true;
    let error = null;
    try {
      io.writeFileSync(fd, formatJournal(entries));
      io.fsyncSync(fd);
    } catch (err) {
      error = err;
    }
    try {
      io.closeSync(fd);
    } catch (err) {
      error ??= err;
    }
    if (error !== null) throw error;
    io.renameSync(temporary, path);
  } catch (err) {
    try {
      if (created) io.rmSync(temporary, { force: true });
    } catch {
      // The first error is the one to report.
    }
    throw err;
  }
  if (io.platform === "win32") return;
  const folder = io.openSync(dirname(path), "r");
  try {
    io.fsyncSync(folder);
  } finally {
    io.closeSync(folder);
  }
}

/** Appends `bytes` to the journal and fsyncs it. */
function appendJournal(path, bytes, io = JOURNAL_IO) {
  const fd = io.openSync(path, "a");
  let error = null;
  try {
    let done = 0;
    while (done < bytes.length) {
      const wrote = io.writeSync(fd, bytes, done, bytes.length - done);
      if (wrote <= 0) throw new Error("the write made no progress");
      done += wrote;
    }
    io.fsyncSync(fd);
  } catch (err) {
    error = err;
  }
  try {
    io.closeSync(fd);
  } catch (err) {
    error ??= err;
  }
  if (error !== null) throw error;
}

/** A `record(entry)` that puts one file on record before its first write:
 *  the first call replaces any older journal with this run's header (and
 *  every record so far), then each record is appended and fsynced. After a
 *  failed append the next call replaces the journal again, so torn bytes never
 *  sit before a later record. Throws what the file system throws; `onDisk()`
 *  says whether this run's journal replaced the older one. `io` is a test
 *  seam (JOURNAL_IO's shape). */
export function journalRecorder(path, io = JOURNAL_IO) {
  const recorded = [];
  let appendable = false;
  let replaced = false;
  return {
    record(entry) {
      if (!appendable) {
        replaceJournal(path, recorded, io);
        appendable = true;
        replaced = true;
      }
      try {
        appendJournal(path, journalRecord(entry), io);
      } catch (err) {
        appendable = false;
        throw err;
      }
      recorded.push(entry);
    },
    onDisk: () => replaced,
  };
}

const NODE_IO = Object.freeze({
  lstatSync,
  openSync,
  fstatSync,
  readSync,
  writeSync,
  ftruncateSync,
  fsyncSync,
  closeSync,
});

function intentRecorded(intent) {
  try {
    intent();
    return true;
  } catch {
    return false;
  }
}

/** The whole file behind `fd`, read until EOF. */
function readAll(io, fd, sizeHint) {
  let buffer = Buffer.allocUnsafe(sizeHint + 1);
  let n = 0;
  for (;;) {
    if (n === buffer.length) {
      const bigger = Buffer.allocUnsafe(buffer.length * 2);
      buffer.copy(bigger, 0, 0, n);
      buffer = bigger;
    }
    const got = io.readSync(fd, buffer, n, buffer.length - n, n);
    if (got === 0) return buffer.subarray(0, n);
    n += got;
  }
}

/**
 * Rewrites one candidate to `blob`, reading, comparing and writing through ONE
 * descriptor, so the bytes it compares are the bytes it overwrites. `intent`
 * runs once every check and the byte comparison passed, right before the
 * first write; when it throws nothing is written (SKIP.unrecorded). Answers
 * WRITTEN or a SKIP reason; throws only for a failure after the first write
 * call started (the file may then be damaged), keeping the first error.
 */
export function rewriteFile(
  { toplevel, path, blob, mode, fileMode, intent = () => {} },
  io = NODE_IO,
) {
  const full = join(toplevel, path);
  let leaf;
  try {
    if (redirectedParent(toplevel, path, io.lstatSync)) return SKIP.redirected;
    leaf = io.lstatSync(full, { bigint: true });
  } catch {
    return SKIP.unreadable;
  }
  if (!leaf.isFile()) return SKIP.notFile;
  let fd;
  try {
    fd = io.openSync(full, "r+");
  } catch (err) {
    return OPEN_SKIPS[err?.code] ?? SKIP.unwritable;
  }
  let started = false;
  let error = null;
  let outcome = SKIP.unreadable;
  try {
    const stat = io.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) outcome = SKIP.notFile;
    // A rename between the lstat and the open hands over another file.
    else if (stat.dev !== leaf.dev || stat.ino !== leaf.ino)
      outcome = SKIP.replaced;
    else if (stat.nlink > 1n) outcome = SKIP.hardLinked;
    else if (fileMode && execBitDiffers(mode, stat.mode))
      outcome = SKIP.execBit;
    else if (!lineEndingsOnly(readAll(io, fd, Number(stat.size)), blob))
      outcome = SKIP.differs;
    else if (!intentRecorded(intent)) outcome = SKIP.unrecorded;
    else {
      started = true;
      let done = 0;
      while (done < blob.length) {
        const wrote = io.writeSync(fd, blob, done, blob.length - done, done);
        if (wrote <= 0) throw new Error("the write made no progress");
        done += wrote;
      }
      io.ftruncateSync(fd, blob.length);
      // A failed sync is a failure after the first write: possibly damaged.
      io.fsyncSync(fd);
      outcome = WRITTEN;
    }
  } catch (err) {
    error = err;
  }
  try {
    io.closeSync(fd);
  } catch (err) {
    if (started && error === null) error = err;
  }
  if (started && error !== null) throw error;
  return error === null ? outcome : SKIP.unreadable;
}

// C0 and C1 controls, DEL and the bidi controls that reorder a printed line.
const QUOTED_RANGES = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x061c, 0x061c],
  [0x200e, 0x200f],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
];

/** A path as printed: JSON-quoted when it holds a C0/C1 control, DEL or a
 *  bidi control, since a path may hold a newline or reorder the line. */
export function shownPath(path) {
  for (const char of path) {
    const code = char.codePointAt(0);
    if (QUOTED_RANGES.some(([lo, hi]) => code >= lo && code <= hi)) {
      const json = JSON.stringify(path);
      return json.replace(
        /[^\x20-\x7e]/g,
        (c) =>
          `${String.fromCharCode(92)}u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
    }
  }
  return path;
}

/** At most MAX_PATHS indented path lines, then `+N more`. */
export function pathLines(paths, suffix = () => "") {
  const lines = paths
    .slice(0, MAX_PATHS)
    .map((p) => `  ${shownPath(p)}${suffix(p)}`);
  if (paths.length > MAX_PATHS) {
    lines.push(`  +${paths.length - MAX_PATHS} more`);
  }
  return lines;
}

/** Every path as an indented line, for lists that ask for action. */
export function allPathLines(paths, suffix = () => "") {
  return paths.map((p) => `  ${shownPath(p)}${suffix(p)}`);
}

function allLfLine(buckets, now = false) {
  const intended = buckets.intended.length;
  const tail =
    intended === 0
      ? ""
      : `, except ${intended} whose .gitattributes asks for no LF (eol=crlf, -text or binary)`;
  return `all ${buckets.checked} checked text files are ${now ? "now " : ""}checked out LF${tail}`;
}

/** The text rows with no working-tree verdict, sorted by what `lstat` finds:
 *  `absent` (not there), `notFile` (a folder or link, or something that is
 *  not a folder standing on its path) and `unreadable` (a regular file git
 *  could not read, or any other lstat failure). A leaf lstat answers ENOTDIR
 *  on POSIX but ENOENT on Windows (measured) when an ancestor is a file, so an
 *  absent answer is checked with `pathState`: only `missing` counts as
 *  absent, one behind a symbolic link or junction (`linked`) has a bucket of
 *  its own, and any answer it cannot place is unreadable. */
export function sortUnchecked(paths, toplevel, lstat = lstatSync) {
  const out = { absent: [], notFile: [], linked: [], unreadable: [] };
  for (const path of paths) {
    try {
      if (lstat(join(toplevel, path)).isFile()) out.unreadable.push(path);
      else out.notFile.push(path);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        out.unreadable.push(path);
      } else {
        const { state } = pathState(toplevel, path, lstat);
        if (state === "missing") out.absent.push(path);
        else if (state === "obstructed" || state === "notFile") {
          out.notFile.push(path);
        } else if (state === "linked") out.linked.push(path);
        else out.unreadable.push(path);
      }
    }
  }
  return out;
}

function uncheckedNote(unchecked, say) {
  if (unchecked.absent.length > 0) {
    say(
      `${unchecked.absent.length} tracked files are not in the working tree and were not checked`,
    );
  }
  if (unchecked.notFile.length > 0) {
    say(
      `${unchecked.notFile.length} tracked files are not a regular file in the working tree and were not checked:`,
    );
    for (const line of pathLines(unchecked.notFile)) say(line);
  }
  if (unchecked.linked.length > 0) {
    say(
      `${unchecked.linked.length} tracked files sit behind a symbolic link or junction in the working tree and were not checked:`,
    );
    for (const line of pathLines(unchecked.linked)) say(line);
  }
}

/** The CRLF-in-the-index paths as `[note, paths, suffix]` groups (`suffix(p)`
 *  is the text after each path line). The renormalize hint is an allowlist,
 *  so a state nobody mapped fails closed: a path takes it only with (a) a
 *  stage-0 entry and no unmerged stage, (b) no linked folder on its path, (c)
 *  the `ls-files -v` tag `H`, (d) a regular file at the working path behind
 *  real folders (`pathState` `file`), (e) a working-tree verdict of lf, crlf or
 *  mixed and (f) the eol=lf rule. Any other path gets the note of its first
 *  failing condition: unmerged; behind a linked folder; skip-worktree;
 *  assume-unchanged; missing; something in the way (a file where a folder
 *  belongs, or a folder or link at the leaf: no checkout, which would delete
 *  it); binary working copy; no eol=lf rule (missing from the tree, or
 *  overridden); anything else (an unmapped tag, verdict or
 *  lstat failure). The conditions that change what a later command does come
 *  first, and each note handles only its own. `state` is `{ rows: Map(path ->
 *  row), ruleMissing, stages, tags, toplevel }`; throws on a path
 *  the stage answer lacks. */
export function splitCommitted(paths, state, lstat = lstatSync) {
  const ruleMissing = new Set(state.ruleMissing);
  const groups = new Map(
    [
      COMMITTED_NOTE,
      COMMITTED_UNMERGED_NOTE,
      COMMITTED_LINKED_NOTE,
      COMMITTED_SKIP_NOTE,
      COMMITTED_ASSUME_NOTE,
      COMMITTED_ABSENT_NOTE,
      COMMITTED_OBSTRUCTED_NOTE,
      COMMITTED_BINARY_NOTE,
      COMMITTED_RULE_NOTE,
      COMMITTED_OTHER_NOTE,
    ].map((note) => [note, []]),
  );
  const inTheWay = new Map();
  const noteFor = (path) => {
    if (!state.stages.stage0.has(path) || state.stages.unmerged.has(path)) {
      if (!state.stages.unmerged.has(path)) {
        throw new Error(
          `${shownPath(path)} is missing from the ls-files -s answer`,
        );
      }
      return COMMITTED_UNMERGED_NOTE;
    }
    const found = pathState(state.toplevel, path, lstat);
    if (found.state === "linked") return COMMITTED_LINKED_NOTE;
    if (found.state === "unknown") return COMMITTED_OTHER_NOTE;
    const tag = state.tags.get(path);
    if (tag === "S" || tag === "s") return COMMITTED_SKIP_NOTE;
    if (tag === "h") return COMMITTED_ASSUME_NOTE;
    if (tag !== "H") return COMMITTED_OTHER_NOTE;
    if (found.state === "missing") return COMMITTED_ABSENT_NOTE;
    if (found.state === "obstructed" || found.state === "notFile") {
      inTheWay.set(path, found.at);
      return COMMITTED_OBSTRUCTED_NOTE;
    }
    const verdict = state.rows.get(path)?.worktree;
    if (verdict === "-text") return COMMITTED_BINARY_NOTE;
    if (!["lf", "crlf", "mixed"].includes(verdict)) return COMMITTED_OTHER_NOTE;
    if (ruleMissing.has(path)) {
      return COMMITTED_RULE_NOTE;
    }
    return COMMITTED_NOTE;
  };
  for (const path of paths) groups.get(noteFor(path)).push(path);
  const suffix = (path) =>
    inTheWay.has(path) ? ` (in the way: ${shownPath(inTheWay.get(path))})` : "";
  return [...groups]
    .filter(([, list]) => list.length > 0)
    .map(([note, list]) => [note, list, suffix]);
}

const PLACEHOLDER = /\{(check|topcheck|journal)\}/g;

/** A note with its placeholders filled: `{check}` as typed from the caller's
 *  folder, `{topcheck}` from the top folder, `{journal}` the journal's path.
 *  One pass over the note's own text, so an inserted path that holds a
 *  placeholder's name stays as it is, and every occurrence is filled. */
export function withChecks(note, checks) {
  const fill = {
    check: () => `node ${shellArg(checks.script)}`,
    topcheck: () => `node ${shellArg(checks.topScript)}`,
    journal: () => shellArg(shownPath(checks.journal ?? "")),
  };
  return note.replace(PLACEHOLDER, (_, name) => fill[name]());
}

/** `line` with ADVISORY_TAIL added when the journal lists advisory records. */
function withAdvisory(line, journal) {
  return journal.advisory.length > 0 ? `${line}; ${ADVISORY_TAIL}` : line;
}

/** Prints `splitCommitted`'s groups. */
function committedNotes(groups, checks, say) {
  for (const [note, paths, suffix] of groups) {
    say(`${paths.length} files have ${withChecks(note, checks)}:`);
    for (const line of allPathLines(paths, suffix)) say(line);
  }
}

/** The advisory records (`{ path, oid, gone }`): the stale ones with a blob
 *  listed with the oid their printed command takes, the ones whose blob is
 *  gone apart; `tail` says when a --convert drops them. */
function advisoryNote(advisory, tail, say) {
  const kept = advisory.filter((entry) => !entry.gone);
  const gone = advisory.filter((entry) => entry.gone);
  if (kept.length > 0) {
    say(`${kept.length} files ${STALE_NOTE}; ${tail}:`);
    for (const { path, oid } of kept) {
      say(`  ${shownPath(path)} (recorded blob ${oid})`);
    }
  }
  if (gone.length > 0) {
    say(`${gone.length} files ${STALE_GONE_NOTE}; ${tail}:`);
    for (const { path, oid } of gone) {
      say(
        `  ${shownPath(path)} (recorded blob ${oid}, not in the object store)`,
      );
    }
  }
}

function binaryNote(paths, say) {
  if (paths.length === 0) return;
  say(`${paths.length} ${BINARY_NOTE}:`);
  for (const line of allPathLines(paths)) say(line);
}

/** The damaged journal records (`{ path, oid, state, at }`), grouped by what
 *  stands at each path, each listed with the recorded blob its note shows. */
function interruptedNote(damaged, checks, say) {
  for (const state of [
    "linked",
    "obstructed",
    "unknown",
    "skip",
    "assume",
    "file",
    "missing",
  ]) {
    const group = damaged.filter((entry) =>
      state === "obstructed"
        ? entry.state === "obstructed" || entry.state === "notFile"
        : entry.state === state,
    );
    if (group.length === 0) continue;
    say(
      `${group.length} files ${withChecks(INTERRUPTED_NOTES[state], checks)}:`,
    );
    for (const { path, at, oid } of group) {
      const way =
        state === "obstructed" ? `in the way: ${shownPath(at)}; ` : "";
      say(`  ${shownPath(path)} (${way}recorded blob ${oid})`);
    }
  }
}

/** Check mode's listing; `committed` is `splitCommitted`'s answer, and
 *  `blocked` (a journal names possibly damaged files) replaces the --convert
 *  offer, which would refuse, with `offer`, the clear-first line. */
function checkTree(before, unchecked, committed, context, say) {
  const { blocked, offer, checks } = context;
  const { checked, crlf, mixed, committedCrlf, binaryWorktree, ruleMissing } =
    before;
  const listed = crlf.length + mixed.length + committedCrlf.length;
  if (listed === 0 && binaryWorktree.length === 0) {
    say(allLfLine(before));
    uncheckedNote(unchecked, say);
    return 0;
  }
  if (crlf.length + mixed.length > 0) {
    say(
      `${crlf.length} files checked out CRLF and ${mixed.length} mixed, of ${checked} checked text files:`,
    );
    for (const line of pathLines([...crlf, ...mixed])) say(line);
    // --convert refuses while the rule is missing, so it is not offered then.
    if (ruleMissing.length === 0 && blocked) say(offer);
    else if (ruleMissing.length === 0) {
      say(
        `convert them with \`node ${shellArg(checks.script)} --convert\` (agents: ask the owner)`,
      );
    }
  }
  committedNotes(committed, checks, say);
  binaryNote(binaryWorktree, say);
  if (ruleMissing.length > 0) {
    say(ruleNote(ruleMissing, listed));
    for (const line of allPathLines(ruleMissing)) say(line);
  }
  uncheckedNote(unchecked, say);
  return 1;
}

/** core.fileMode as git reads it: unset (exit 1, no output) is git's default,
 *  true; throws on any other failure. */
function readFileMode(read) {
  const result = read(FILEMODE_ARGS);
  if (result.ok) {
    const value = result.stdout.toString("utf8").trim();
    if (value === "true") return true;
    if (value === "false") return false;
    throw new Error(
      `git config answered ${shownPath(value)} for core.fileMode`,
    );
  }
  if (
    result.status === 1 &&
    result.stdout.length === 0 &&
    result.stderr.trim() === ""
  ) {
    return true;
  }
  throw failed(FILEMODE_ARGS, result);
}

/**
 * Which candidates may be rewritten and which stale-stat LF files may be
 * refreshed, each with its planned stage-0 `{ path, mode, oid }`. Reads only;
 * throws when a read fails, does not parse, or does not list a path asked
 * about.
 */
function planRewrite(candidates, refreshable, read, skipped) {
  const marks = markEntries(readOk(read, MARKS_ARGS));
  const stages = stageEntries(readOk(read, STAGE_ARGS));
  const asked = [...candidates, ...refreshable];
  for (const path of asked) {
    if (!marks.listed.has(path)) {
      throw new Error(
        `${shownPath(path)} is missing from the ls-files -v answer`,
      );
    }
    if (!stages.stage0.has(path) && !stages.unmerged.has(path)) {
      throw new Error(
        `${shownPath(path)} is missing from the ls-files -s answer`,
      );
    }
  }
  const filtered = attrFiltered(read, asked);
  const reasonFor = (path) => {
    if (filtered.has(path)) return SKIP.filter;
    if (marks.marked.has(path)) return SKIP.marked;
    if (!stages.stage0.has(path)) return SKIP.unmerged;
    if (!REGULAR_MODES.has(stages.stage0.get(path).mode)) return SKIP.notFile;
    return null;
  };
  const pending = [];
  for (const path of candidates) {
    const reason = reasonFor(path);
    if (reason === null) pending.push({ path, ...stages.stage0.get(path) });
    else skipped.set(path, reason);
  }
  const refresh = [];
  for (const path of refreshable) {
    if (reasonFor(path) === null)
      refresh.push({ path, ...stages.stage0.get(path) });
  }
  return { pending, refresh, marks, stages };
}

const SAME = "same";
const OTHER = "other";
const UNREAD = "unread";

/** Whether a stale-stat LF file is exactly its stage-0 blob, so a `git add`
 *  only refreshes its index entry. The plan's skips apply (filter, marks,
 *  unmerged, mode), then here the linked-folder, regular-file and exec-bit
 *  checks; not the hard-link check: it guards an in-place rewrite, and
 *  nothing here is written. Answers SAME, OTHER (a real edit, left alone silently) or
 *  UNREAD (lstat or read threw). */
function stillIndexContent({ path, mode }, blob, toplevel, fileMode) {
  try {
    if (redirectedParent(toplevel, path)) return OTHER;
    const full = join(toplevel, path);
    const stat = lstatSync(full);
    if (!stat.isFile()) return OTHER;
    if (fileMode && execBitDiffers(mode, stat.mode)) return OTHER;
    return readFileSync(full).equals(blob) ? SAME : OTHER;
  } catch {
    return UNREAD;
  }
}

function convertTree(
  rows,
  before,
  unchecked,
  runGit,
  read,
  toplevel,
  journal,
  hooks,
  io,
) {
  const { say, warn, checks } = io;
  const { crlf, mixed, committedCrlf, ruleMissing } = before;
  let journalOnDisk = journal.entries !== null;
  const recorder = journalRecorder(journal.path);
  // A journal problem at the end is a write problem: exit 1.
  const closeJournal = (entries) => {
    if (!journalOnDisk && !recorder.onDisk() && entries.length === 0)
      return true;
    try {
      writeJournal(journal.path, entries);
      journalOnDisk = entries.length > 0;
      return true;
    } catch (err) {
      warn(
        `could not update the --convert journal ${shownPath(journal.path)}: ${err.message}`,
      );
      return false;
    }
  };
  let refreshable;
  try {
    const stale = new Set(
      nulRecords(readOk(read, DIFF_FILES_ARGS), "diff-files").map((record) => {
        if (record.length === 0)
          throw new Error("a diff-files record is empty");
        return decodePath(record, "diff-files");
      }),
    );
    // Already LF and asked to be: a run stopped between its rewrite and its
    // add leaves these with a stale index entry. Other paths are real edits.
    refreshable = rows
      .filter(
        (row) =>
          stale.has(row.path) &&
          TEXT_INDEX.has(row.index) &&
          row.worktree === "lf" &&
          row.attrs.includes("eol=lf") &&
          !intendedRow(row),
      )
      .map((row) => row.path);
  } catch (err) {
    warn(err.message);
    return 2;
  }
  const listed = crlf.length + mixed.length + committedCrlf.length;
  if (listed === 0 && refreshable.length === 0) {
    say(`nothing to convert: ${allLfLine(before)}`);
    binaryNote(before.binaryWorktree, say);
    uncheckedNote(unchecked, say);
    const closed = closeJournal([]);
    return closed && before.binaryWorktree.length === 0 ? 0 : 1;
  }
  if (ruleMissing.length > 0) {
    warn(
      `the .gitattributes rules in effect do not set eol=lf for ${ruleMissing.length} of the ${listed} files checked out CRLF or mixed or with CRLF in the index; ${RULE_REMEDY}, then run --convert again:`,
    );
    for (const line of allPathLines(ruleMissing)) warn(line);
    return 2;
  }

  const skipped = new Map();
  let plan;
  let blobs;
  let fileMode;
  try {
    fileMode = readFileMode(read);
    plan = planRewrite([...crlf, ...mixed], refreshable, read, skipped);
    blobs = readBlobs(
      read,
      [...plan.pending, ...plan.refresh].map((entry) => entry.oid),
    );
  } catch (err) {
    warn(err.message);
    return 2;
  }
  const refreshed = [];
  const unread = [];
  for (const entry of plan.refresh) {
    const found = stillIndexContent(
      entry,
      blobs.get(entry.oid),
      toplevel,
      fileMode,
    );
    if (found === SAME) refreshed.push(entry);
    else if (found === UNREAD) unread.push(entry.path);
  }
  let problem = false;
  const written = [];
  const damaged = [];
  // Said after the run's other output, on every path that returns once the
  // rewrites are done; the journal keeps only the files that may be damaged.
  const finish = (code) => {
    const damagedPaths = new Set(damaged.map((d) => d.path));
    const kept = plan.pending.filter((entry) => damagedPaths.has(entry.path));
    const closed = closeJournal(kept);
    if (unread.length > 0) {
      warn(
        `could not read ${unread.length} files with a stale index entry; they were not refreshed:`,
      );
      for (const line of allPathLines(unread)) warn(line);
    }
    return unread.length > 0 || !closed ? Math.max(code, 1) : code;
  };
  let recordError = null;
  for (const { path, mode, oid } of plan.pending) {
    hooks.beforeRewrite(path);
    let outcome;
    try {
      outcome = hooks.rewrite({
        toplevel,
        path,
        blob: blobs.get(oid),
        mode,
        fileMode,
        // On record only once the byte check passed: a file skipped as an
        // edit is never named as possibly damaged.
        intent: () => {
          try {
            recorder.record({ path, mode, oid });
          } catch (err) {
            recordError ??= err;
            throw err;
          }
        },
      });
    } catch (err) {
      damaged.push({ path, err });
      continue;
    }
    if (outcome === WRITTEN) written.push(path);
    else skipped.set(path, outcome);
  }
  if (recordError !== null) {
    problem = true;
    warn(
      `${JOURNAL_UNWRITABLE} ${shownPath(journal.path)} (${firstLine(String(recordError?.message ?? recordError))}); each file it could not record was left as it is`,
    );
  }
  if (damaged.length > 0) {
    problem = true;
    warn(`${damaged.length} files ${withChecks(DAMAGED_NOTE, checks)}:`);
    for (const { path, err } of damaged) {
      warn(`  ${shownPath(path)} (${firstLine(String(err?.message ?? err))})`);
    }
  }

  const refreshedPaths = refreshed.map((entry) => entry.path);
  const added = [...written, ...refreshedPaths];
  let latestStages = plan.stages;
  let addOk = true;
  if (added.length > 0) {
    hooks.beforeAdd(written);
    const add = runGit(ADD_ARGS, {
      input: Buffer.from(added.map((p) => `${p}\0`).join("")),
    });
    if (!add.ok) {
      addOk = false;
      problem = true;
      warn(
        `wrote ${written.length} files; git add failed: ${firstLine(add.stderr)}`,
      );
      warn(
        "git may already have refreshed some of these index entries; the rest still show their files modified with an empty diff; run --convert again, which refreshes them:",
      );
      for (const [label, paths] of [
        ["rewritten files", written],
        ["index refreshes", refreshedPaths],
      ]) {
        if (paths.length === 0) continue;
        warn(`  ${label} (${paths.length}):`);
        for (const line of allPathLines(paths)) warn(`  ${line}`);
      }
    }
    // Read even after a failed add: git can stage some paths and fail on
    // others. The baseline is the plan's, taken before any write: stricter
    // than one recorded after the writes.
    try {
      latestStages = stageEntries(readOk(read, STAGE_ARGS));
    } catch (err) {
      warn(`the index could not be read after git add: ${err.message}`);
      return finish(1);
    }
    const { stage0, unmerged } = latestStages;
    const planned = new Map(
      [...plan.pending, ...plan.refresh].map((entry) => [entry.path, entry]),
    );
    // A cacheinfo restore would collapse a conflict's stages, so a path that
    // became unmerged gets the conflict note instead.
    const conflicted = added.filter((p) => unmerged.has(p));
    if (conflicted.length > 0) {
      problem = true;
      warn(`${conflicted.length} ${CONFLICT_NOTE}:`);
      for (const line of allPathLines(conflicted)) warn(line);
    }
    const moved = added.filter((p) => {
      if (unmerged.has(p)) return false;
      const now = stage0.get(p);
      const was = planned.get(p);
      return now === undefined || now.mode !== was.mode || now.oid !== was.oid;
    });
    if (moved.length > 0) {
      problem = true;
      warn(`${moved.length} ${MOVED_NOTE}:`);
      for (const p of moved) {
        const { mode, oid } = planned.get(p);
        warn(`  ${mode},${oid},${shownPath(p)}`);
      }
    }
  }

  let after;
  let afterRows;
  try {
    afterRows = readTextRows(runGit);
    after = classify(afterRows);
  } catch (err) {
    warn(`the listing could not be read after the rewrite: ${err.message}`);
    return finish(1);
  }
  if (addOk) {
    say(`converted ${written.length} files`);
    if (refreshed.length > 0) {
      say(
        `${refreshed.length} files were already LF; their index entries were refreshed`,
      );
    }
  }
  if (after.text !== before.text) {
    warn(
      `the listing afterwards holds ${after.text} text files where it held ${before.text}`,
    );
    problem = true;
  }
  const byReason = new Map();
  for (const [path, reason] of skipped) {
    const paths = byReason.get(reason);
    if (paths === undefined) byReason.set(reason, [path]);
    else paths.push(path);
  }
  for (const [reason, paths] of byReason) {
    say(`${paths.length} files left as they are: ${reason}:`);
    for (const line of pathLines(paths)) say(line);
  }
  const unexplained = [...after.crlf, ...after.mixed].filter(
    (p) => !skipped.has(p),
  );
  if (unexplained.length > 0) {
    warn(`${unexplained.length} files are still checked out CRLF or mixed:`);
    for (const line of pathLines(unexplained)) warn(line);
  }
  // git gives an empty verdict for a file it cannot read, which no count
  // above holds, so each rewritten or refreshed path must read as LF.
  const verdicts = new Map(afterRows.map((row) => [row.path, row.worktree]));
  const notLf = added.filter((p) => verdicts.get(p) !== "lf");
  if (notLf.length > 0) {
    problem = true;
    warn(
      `${notLf.length} files this run rewrote or refreshed do not read as LF in the listing afterwards:`,
    );
    for (const line of allPathLines(notLf, (p) =>
      verdicts.has(p) ? ` (w/${verdicts.get(p)})` : " (not listed)",
    )) {
      warn(line);
    }
  }
  try {
    committedNotes(
      splitCommitted(after.committedCrlf, {
        rows: new Map(afterRows.map((row) => [row.path, row])),
        ruleMissing: after.ruleMissing,
        stages: latestStages,
        tags: plan.marks.tags,
        toplevel,
      }),
      checks,
      say,
    );
  } catch (err) {
    warn(
      `the files with CRLF in the index could not be sorted: ${err.message}`,
    );
    problem = true;
  }
  binaryNote(after.binaryWorktree, say);
  // Rewritten and refreshed paths are named by the verdict check above.
  const addedSet = new Set(added);
  const finalUnchecked = sortUnchecked(
    after.unchecked.filter((p) => !addedSet.has(p)),
    toplevel,
  );
  uncheckedNote(finalUnchecked, say);
  if (finalUnchecked.unreadable.length > 0) {
    problem = true;
    warn(
      `could not read ${finalUnchecked.unreadable.length} tracked files that are in the working tree:`,
    );
    for (const line of allPathLines(finalUnchecked.unreadable)) warn(line);
  }
  const left =
    after.crlf.length +
    after.mixed.length +
    after.committedCrlf.length +
    after.binaryWorktree.length;
  // A skipped file counts even when the listing no longer shows it CRLF (it
  // became a folder, or went away).
  if (left === 0 && skipped.size === 0 && !problem && unread.length === 0) {
    const code = finish(0);
    if (code === 0) say(allLfLine(after, true));
    return code;
  }
  return finish(1);
}

/** The CLI, returning its exit code; never calls process.exit. `rewrite`,
 *  `beforeRewrite(path)` (right before each rewrite's open) and
 *  `beforeAdd(written)` are test seams around the rewrite. */
export function run({
  argv = [],
  cwd = process.cwd(),
  env = process.env,
  spawn = spawnSync,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
  rewrite = rewriteFile,
  beforeRewrite = () => {},
  beforeAdd = () => {},
} = {}) {
  const say = (line) => stdout(`${PREFIX}${line}\n`);
  const warn = (line) => stderr(`${PREFIX}${line}\n`);
  const script = scriptFrom(cwd);
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    if (quotesByHand(script)) say(HAND_QUOTE_LINE);
    for (const line of usage(script)) say(line);
    return 0;
  }
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--convert")) {
    if (quotesByHand(script)) warn(HAND_QUOTE_LINE);
    warn(usage(script)[0]);
    return 2;
  }
  const convert = argv.length === 1;
  // Both discovery commands run in `cwd` and the rest at the toplevel, so a
  // relative location would name two places; refused, never resolved here.
  const relativeVars = relativeLocationVars(env);
  if (relativeVars.length > 0) {
    warn(
      `${relativeVars.join(", ")} ${relativeVars.length === 1 ? "holds" : "hold"} a relative path, which this script's git commands would read from two folders (yours and the repository's top folder); set each to an absolute path or unset it`,
    );
    return 2;
  }
  // The children never see these (childGitEnv), but the owner's own shell,
  // where the printed commands run, does.
  const switches = pathspecVars(env);
  if (switches.length > 0) {
    say(
      `${switches.join(", ")} ${switches.length === 1 ? PATHSPEC_WARNING.one : PATHSPEC_WARNING.many}`,
    );
  }

  const here = gitRunner(cwd, env, spawn);
  const inside = here(["rev-parse", "--is-inside-work-tree"], {
    timeout: READ_TIMEOUT_MS,
  });
  if (inside.status === null) {
    warn(`could not run git: ${firstLine(inside.stderr)}`);
    return 2;
  }
  if (!inside.ok || inside.stdout.toString("utf8").trim() !== "true") {
    const why =
      inside.stderr.trim() === "" ? "" : ` (${firstLine(inside.stderr)})`;
    warn(
      `not inside a git work tree${why}; run it from a folder of the repository`,
    );
    return 2;
  }
  const top = here(["rev-parse", "--show-toplevel"], {
    timeout: READ_TIMEOUT_MS,
  });
  if (!top.ok) {
    warn(
      `could not read the repository's top folder: ${firstLine(top.stderr)}`,
    );
    return 2;
  }
  let toplevel;
  try {
    toplevel = parseToplevel(top.stdout);
  } catch (err) {
    warn(err.message);
    return 2;
  }

  const runGit = gitRunner(toplevel, env, spawn);
  const read = (args, input) =>
    runGit(args, { timeout: READ_TIMEOUT_MS, input });
  // Read before anything that can exit 0: a journal names the files a killed
  // --convert was rewriting. Check mode only reports; it never writes it.
  const checks = { script, topScript: scriptFrom(toplevel) };
  let journal;
  try {
    journal = readJournal(read, toplevel);
  } catch (err) {
    warn(err.message);
    return 2;
  }
  checks.journal = journal.path;
  // Every record is shown before --convert refuses, so the owner sees each
  // one at least once before any run drops it.
  const refusing = convert && journal.damaged.length > 0;
  const printed = [checks.script, checks.topScript];
  if (refusing) printed.push(journal.path);
  if (printed.some(quotesByHand)) (refusing ? warn : say)(HAND_QUOTE_LINE);
  if (refusing) {
    interruptedNote(journal.damaged, checks, warn);
    advisoryNote(journal.advisory, STALE_TAIL.check, warn);
    warn(withAdvisory(withChecks(REFUSED_NOTE, checks), journal));
    return 2;
  }
  interruptedNote(journal.damaged, checks, say);
  // Advisory records never block, and nothing is written for them here: the
  // journal the next record call creates, or the final close, drops them.
  advisoryNote(
    journal.advisory,
    convert ? STALE_TAIL.convert : STALE_TAIL.check,
    say,
  );
  const interrupted = (code) =>
    journal.damaged.length > 0 || journal.advisory.length > 0
      ? Math.max(code, 1)
      : code;
  let rows;
  try {
    rows = readTextRows(runGit);
  } catch (err) {
    warn(err.message);
    return 2;
  }
  const before = classify(rows);
  const unchecked = sortUnchecked(before.unchecked, toplevel);
  if (unchecked.unreadable.length > 0) {
    warn(
      `could not read ${unchecked.unreadable.length} tracked files that are in the working tree:`,
    );
    for (const line of allPathLines(unchecked.unreadable)) warn(line);
    return 2;
  }
  if (convert) {
    return interrupted(
      convertTree(
        rows,
        before,
        unchecked,
        runGit,
        read,
        toplevel,
        journal,
        { rewrite, beforeRewrite, beforeAdd },
        { say, warn, checks },
      ),
    );
  }
  // Reads only, neither refreshes the index: the renormalize advice depends on
  // each path's stages and `ls-files -v` tag.
  let committed;
  try {
    committed = splitCommitted(before.committedCrlf, {
      rows: new Map(rows.map((row) => [row.path, row])),
      ruleMissing: before.ruleMissing,
      stages: journal.stages ?? stageEntries(readOk(read, STAGE_ARGS)),
      tags: markEntries(readOk(read, MARKS_ARGS)).tags,
      toplevel,
    });
  } catch (err) {
    warn(err.message);
    return 2;
  }
  return interrupted(
    checkTree(
      before,
      unchecked,
      committed,
      {
        blocked: journal.damaged.length > 0,
        offer: withAdvisory(BLOCKED_OFFER, journal),
        checks,
      },
      say,
    ),
  );
}

// Main-module detection by PATH comparison, not `import.meta.main`: that form
// only exists from node 24.2 and fails SILENTLY on older runtimes.
/** Whether node was started on this script, through a symbolic link or
 *  junction included (node runs the real file, so `import.meta.url` names it
 *  while `argv[1]` keeps the link); a failed realpath falls back to the plain
 *  path compare. */
function startedHere(argv1) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(SCRIPT_FILE);
  } catch {
    return resolve(argv1) === SCRIPT_FILE;
  }
}

if (startedHere(process.argv[1])) {
  // libuv and cmd skip the cwd for a bare command name only when the PARENT
  // env has this variable (any value); both discovery commands run in the
  // caller's folder, the switch to the toplevel coming after
  // `--show-toplevel`. Set here, not in run, so tests' env stays as it was.
  if (process.platform === "win32") {
    process.env.NoDefaultCurrentDirectoryInExePath = "1";
  }
  try {
    process.exitCode = run({ argv: process.argv.slice(2) });
  } catch (err) {
    process.stderr.write(`${PREFIX}${err?.stack ?? err}\n`);
    process.exitCode = 2;
  }
}
