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
// Before its first rewrite --convert records every planned file in a journal
// in the git folder, and at its final listing keeps only the files a failed
// write may have damaged. Every run reads a journal it finds first: a run
// killed mid-write is named there, and --convert refuses until it is restored.
// Printed recovery commands use `:(top,literal)` pathspecs, which name a
// root-relative path from any folder.
// Every git command after `rev-parse --show-toplevel` runs at the toplevel, and
// the listings name the `:/` pathspec: a relative pathspec from a subfolder
// would list that folder alone.
// Writes run without a timeout: on Windows a timeout kills only the
// Git\cmd\git.exe shim, and the real git would keep writing.
// Fails closed: a failed git read, an unreadable record or a path that is not
// UTF-8 is exit 2 before any write, never a clean answer.
// Exit codes: 0 every checked text file is LF; 1 files still CRLF or mixed,
// files left as they are (any skip), files with CRLF in the index, text files
// holding binary content, files an interrupted --convert may have damaged, or
// a write or refresh problem; 2 refused or could not run, before any write.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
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
  "CRLF in the index (committed, or staged); --convert cannot fix these: renormalize each in a commit of its own with `git add --renormalize -- ':(top,literal)<path>'` (it also stages any other edit to that file)";
const COMMITTED_ABSENT_NOTE =
  "CRLF in the index but are missing from the working tree; restore each with `git checkout -- ':(top,literal)<path>'` (or delete it in a commit) before renormalizing";
const BINARY_NOTE =
  "tracked text files hold binary content in the working tree (a NUL, or a lone CR such as an interrupted rewrite can leave); compare each with the index (`git diff -- ':(top,literal)<path>'`)";
const DAMAGED_NOTE =
  "failed partway through the rewrite and may be damaged; restore each with `git checkout -- ':(top,literal)<path>'`";
const MOVED_NOTE =
  "index entries changed between the plan and git add (an edit saved meanwhile, or another git command); check each with `git diff --cached -- ':(top,literal)<path>'`, then restore its planned entry with `git update-index --add --cacheinfo <mode>,<oid>,<path>`";
const INTERRUPTED_NOTE =
  "may have been damaged by an interrupted --convert; check each with `git diff -- ':(top,literal)<path>'` and restore it with `git checkout -- ':(top,literal)<path>'`";

/** This script's path from `cwd`, with forward slashes, as a caller types it. */
export function scriptFrom(cwd) {
  return relative(cwd, SCRIPT_FILE).replaceAll("\\", "/");
}

function usage(script) {
  return [
    `usage: node ${script} [--convert | --help]`,
    "  (no flag)  list tracked text files checked out CRLF or mixed; runs only read commands and never refreshes the index",
    "  --convert  owner only: rewrite each such file to its index content (LF) when they differ only in line endings, then git add exactly those files (and files already LF whose index entry is stale)",
    "  close editors and other git tools before --convert: like git checkout, it cannot protect a file or index entry that something else changes while it runs",
    "  exit codes: 0 every checked text file is LF; 1 files still CRLF or mixed, files left as they are (any skip), files with CRLF in the index, text files holding binary content, files an interrupted --convert may have damaged, or a write or refresh problem; 2 refused or could not run, before any write",
    "  --convert keeps a journal in the git folder while it rewrites; after an interrupted run, the next run names any file the interruption may have damaged, and --convert refuses until it is restored",
    `  lists of files left as they are show at most ${MAX_PATHS} paths, then +N more; lists of files that need your action show every path`,
  ];
}

function ruleNote(missing, listed) {
  return `the .gitattributes rules in effect do not set eol=lf for ${missing} of the ${listed} files listed above; merge an up-to-date master that carries \`* text=auto eol=lf\` into this branch, then convert`;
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
 * binary (`w/-text`: a NUL, or a lone CR such as an interrupted rewrite can
 * leave) is `binaryWorktree`: not checked, never a candidate. `ruleMissing`
 * holds the offenders whose attrs do not carry exactly `eol=lf` (git ignores
 * a value it does not know).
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
    if (!intended && row.worktree === "-text") {
      out.binaryWorktree.push(row.path);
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

/** `{ listed: Set, marked: Set }` from `git ls-files -z -v`: every listed path,
 *  and those marked assume-unchanged (a lowercase tag) or skip-worktree (`S`);
 *  throws on a record or tag it cannot read. */
export function markEntries(stdoutBuffer) {
  const listed = new Set();
  const marked = new Set();
  for (const record of nulRecords(stdoutBuffer, "ls-files -v")) {
    const tag = String.fromCharCode(record[0] ?? 0);
    if (record.length < 3 || record[1] !== 32 || !MARK_TAGS.has(tag)) {
      throw new Error(`unreadable ls-files -v record: ${shownRecord(record)}`);
    }
    const path = decodePath(record.subarray(2), "ls-files -v");
    listed.add(path);
    if (tag === "S" || (tag >= "a" && tag <= "z")) marked.add(path);
  }
  return { listed, marked };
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

/** The journal's bytes for `entries` (`{ path, mode, oid }`). */
export function formatJournal(entries) {
  return Buffer.concat([
    Buffer.from(JOURNAL_HEADER),
    ...entries.map(({ path, mode, oid }) =>
      Buffer.from(`${mode} ${oid}\t${path}\0`),
    ),
  ]);
}

/** The `{ path, mode, oid }` entries of a journal's bytes; throws, naming what
 *  is wrong, on any byte `formatJournal` would not write: another header, a
 *  record it cannot read, an empty, non-UTF-8 or non-root-relative path, a
 *  missing final NUL or a duplicate path. */
export function parseJournal(bytes) {
  const header = Buffer.from(JOURNAL_HEADER);
  if (!bytes.subarray(0, header.length).equals(header)) {
    throw new Error("its first line is not `eol-convert journal v1`");
  }
  const body = bytes.subarray(header.length);
  if (body.length > 0 && body.at(-1) !== 0) {
    throw new Error("its last record does not end in NUL");
  }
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

/** Whether a journal entry's working file equals its planned blob apart from
 *  CRLF pairs; absent, unreadable, behind a linked folder, not a regular file
 *  or a missing blob all answer false (possibly damaged). */
function journalIntact({ path }, blob, toplevel) {
  if (blob === undefined) return false;
  try {
    if (redirectedParent(toplevel, path)) return false;
    const full = join(toplevel, path);
    if (!lstatSync(full).isFile()) return false;
    return lineEndingsOnly(readFileSync(full), blob);
  } catch {
    return false;
  }
}

/** `{ path, entries, damaged }`: where the journal goes, its entries (null
 *  when there is none) and the paths among them an interrupted run may have
 *  damaged. Reads only; throws on a failed read or a journal it cannot read. */
function readJournal(read, toplevel) {
  const path = parseJournalPath(readOk(read, JOURNAL_ARGS), toplevel);
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    if (err?.code === "ENOENT") return { path, entries: null, damaged: [] };
    throw new Error(
      `could not read the --convert journal ${shownPath(path)}: ${err.message}`,
    );
  }
  let entries;
  try {
    entries = parseJournal(bytes);
  } catch (err) {
    throw new Error(
      `the --convert journal ${shownPath(path)} is not one this script wrote (${err.message}); check the working tree with \`git status\` and \`git diff\` before you delete it`,
    );
  }
  const blobs = readBlobs(
    read,
    entries.map((entry) => entry.oid),
    { missing: true },
  );
  const damaged = entries
    .filter((entry) => !journalIntact(entry, blobs.get(entry.oid), toplevel))
    .map((entry) => entry.path);
  return { path, entries, damaged };
}

/** Replaces the journal with `entries` through a renamed temporary file, or
 *  deletes it when there are none; throws what the file system throws. */
function writeJournal(path, entries) {
  if (entries.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  const temporary = `${path}.tmp`;
  try {
    writeFileSync(temporary, formatJournal(entries), { flush: true });
    renameSync(temporary, path);
  } catch (err) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // The first error is the one to report.
    }
    throw err;
  }
}

const NODE_IO = Object.freeze({
  lstatSync,
  openSync,
  fstatSync,
  readSync,
  writeSync,
  ftruncateSync,
  closeSync,
});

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
 * descriptor, so the bytes it compares are the bytes it overwrites. Answers
 * WRITTEN or a SKIP reason; throws only for a failure after the first write
 * call started (the file may then be damaged), keeping the first error.
 */
export function rewriteFile(
  { toplevel, path, blob, mode, fileMode },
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
    else {
      started = true;
      let done = 0;
      while (done < blob.length) {
        const wrote = io.writeSync(fd, blob, done, blob.length - done, done);
        if (wrote <= 0) throw new Error("the write made no progress");
        done += wrote;
      }
      io.ftruncateSync(fd, blob.length);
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
 *  `absent` (not there), `notFile` (a folder or link) and `unreadable` (a
 *  regular file git could not read, or any other lstat failure). */
export function sortUnchecked(paths, toplevel, lstat = lstatSync) {
  const out = { absent: [], notFile: [], unreadable: [] };
  for (const path of paths) {
    try {
      if (lstat(join(toplevel, path)).isFile()) out.unreadable.push(path);
      else out.notFile.push(path);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR")
        out.absent.push(path);
      else out.unreadable.push(path);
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
}

/** The CRLF-in-the-index list, split: a present file takes the renormalize
 *  hint, one missing from the working tree must be restored first (a
 *  renormalize of a deleted file fails). */
function committedNotes(paths, unchecked, say) {
  const absent = new Set(unchecked.absent);
  const missing = paths.filter((p) => absent.has(p));
  const present = paths.filter((p) => !absent.has(p));
  if (present.length > 0) {
    say(`${present.length} files have ${COMMITTED_NOTE}:`);
    for (const line of allPathLines(present)) say(line);
  }
  if (missing.length > 0) {
    say(`${missing.length} files have ${COMMITTED_ABSENT_NOTE}:`);
    for (const line of allPathLines(missing)) say(line);
  }
}

function binaryNote(paths, say) {
  if (paths.length === 0) return;
  say(`${paths.length} ${BINARY_NOTE}:`);
  for (const line of allPathLines(paths)) say(line);
}

function interruptedNote(paths, say) {
  say(`${paths.length} files ${INTERRUPTED_NOTE}:`);
  for (const line of allPathLines(paths)) say(line);
}

function checkTree(before, unchecked, script, say) {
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
    if (ruleMissing.length === 0) {
      say(
        `convert them with \`node ${script} --convert\` (agents: ask the owner)`,
      );
    }
  }
  committedNotes(committedCrlf, unchecked, say);
  binaryNote(binaryWorktree, say);
  if (ruleMissing.length > 0) say(ruleNote(ruleMissing.length, listed));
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
  return { pending, refresh };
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
  const { say, warn } = io;
  const { crlf, mixed, committedCrlf, ruleMissing } = before;
  let journalOnDisk = journal.entries !== null;
  // A journal problem at the end is a write problem: exit 1.
  const closeJournal = (entries) => {
    if (!journalOnDisk && entries.length === 0) return true;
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
      `the .gitattributes rules in effect do not set eol=lf for ${ruleMissing.length} of the ${listed} files checked out CRLF or mixed or with CRLF in the index (first: ${shownPath(ruleMissing[0])}): merge an up-to-date master that carries \`* text=auto eol=lf\` into this branch, then run --convert again`,
    );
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
  // Every planned file is on record before the first byte is written, so a
  // run killed mid-write is named by the next one.
  if (plan.pending.length > 0) {
    try {
      writeJournal(journal.path, plan.pending);
      journalOnDisk = true;
    } catch (err) {
      warn(
        `could not write the --convert journal ${shownPath(journal.path)}, so nothing was rewritten: ${err.message}`,
      );
      return 2;
    }
  }

  let problem = false;
  const written = [];
  const damaged = [];
  // Said after the run's other output, on every path that returns once the
  // rewrites are done; the journal keeps only the files that may be damaged.
  const finish = (code) => {
    const kept = plan.pending.filter((entry) =>
      damaged.some((d) => d.path === entry.path),
    );
    const closed = closeJournal(kept);
    if (unread.length > 0) {
      warn(
        `could not read ${unread.length} files with a stale index entry; they were not refreshed:`,
      );
      for (const line of allPathLines(unread)) warn(line);
    }
    return unread.length > 0 || !closed ? Math.max(code, 1) : code;
  };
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
      });
    } catch (err) {
      damaged.push({ path, err });
      continue;
    }
    if (outcome === WRITTEN) written.push(path);
    else skipped.set(path, outcome);
  }
  if (damaged.length > 0) {
    problem = true;
    warn(`${damaged.length} files ${DAMAGED_NOTE}:`);
    for (const { path, err } of damaged) {
      warn(`  ${shownPath(path)} (${firstLine(String(err?.message ?? err))})`);
    }
  }

  const added = [...written, ...refreshed.map((entry) => entry.path)];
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
        "their index entries still show them modified with an empty diff; run --convert again, which refreshes them:",
      );
      for (const line of allPathLines(written)) warn(line);
    }
    // Read even after a failed add: git can stage some paths and fail on
    // others. The baseline is the plan's, taken before any write: stricter
    // than one recorded after the writes.
    let stage0;
    try {
      ({ stage0 } = stageEntries(readOk(read, STAGE_ARGS)));
    } catch (err) {
      warn(`the index could not be read after git add: ${err.message}`);
      return finish(1);
    }
    const planned = new Map(
      [...plan.pending, ...plan.refresh].map((entry) => [entry.path, entry]),
    );
    const moved = added.filter((p) => {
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
  try {
    after = classify(readTextRows(runGit));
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
  committedNotes(after.committedCrlf, unchecked, say);
  binaryNote(after.binaryWorktree, say);
  uncheckedNote(unchecked, say);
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
    for (const line of usage(script)) say(line);
    return 0;
  }
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--convert")) {
    warn(usage(script)[0]);
    return 2;
  }
  const convert = argv.length === 1;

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
  let journal;
  try {
    journal = readJournal(read, toplevel);
  } catch (err) {
    warn(err.message);
    return 2;
  }
  if (journal.damaged.length > 0) {
    if (convert) {
      interruptedNote(journal.damaged, warn);
      warn(
        `--convert refuses until each is restored; the journal ${shownPath(journal.path)} stays until then`,
      );
      return 2;
    }
    interruptedNote(journal.damaged, say);
  }
  const interrupted = (code) =>
    journal.damaged.length > 0 ? Math.max(code, 1) : code;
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
  return convert
    ? convertTree(
        rows,
        before,
        unchecked,
        runGit,
        read,
        toplevel,
        journal,
        { rewrite, beforeRewrite, beforeAdd },
        { say, warn },
      )
    : interrupted(checkTree(before, unchecked, script, say));
}

// Main-module detection by PATH comparison, not `import.meta.main`: that form
// only exists from node 24.2 and fails SILENTLY on older runtimes.
if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_FILE) {
  // libuv and cmd skip the cwd for a bare command name only when the PARENT
  // env has this variable (any value); the first git runs in the caller's
  // folder. Set here, not in run, so tests' env stays as it was.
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
