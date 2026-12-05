// Pins the terminal lifetime invariant: a view mount never opens a process.
// The backend's open has one frontend declaration (src/lib/pty.ts) and one
// caller, the terminal session registry (src/features/terminal/sessions.ts), and
// a session starts only from the registry, the task store, or the agent-shell
// module (allowed, not required). A view that opened a PTY, or started a
// session, from an effect would re-run a process in whatever folder it mounted
// in; this scan fails it.
//
// CONTRACT. It reads masked source (comments and string text blanked) under
// src/, src/test/ excluded, and runs nothing. It keys on the identifier
// `ptyOpen`, so an aliased import or a bare reference outside the two files
// fails too; it matches the backend command only as a quoted literal, so a
// command name assembled at run time, or a call reached through a computed
// property or re-export under another name, is out of its sight. A session
// start is matched in call form (`startTerminalSession(`), so a start passed
// around by reference is out of its sight too.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { maskNonCode } from "./lib/ts-mask.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const OPEN_DECL = "src/lib/pty.ts";
const OPEN_CALLER = "src/features/terminal/sessions.ts";
const OPEN_FILES = new Set([OPEN_DECL, OPEN_CALLER]);
const START_FILES = new Set([
  OPEN_CALLER,
  "src/lib/stores/taskRun.ts",
  "src/features/terminal/session-shells.ts",
]);

const OPEN_IDENT = /(?<![\w$])ptyOpen(?![\w$])/;
const OPEN_COMMAND = /(["'`])pty_open\1/;
const START_CALL = /(?<![\w$])startTerminalSession\s*\(/;

/** Every .ts / .tsx file under src/ but src/test/, repo-relative with "/". */
function corpus() {
  const files = {};
  for (const entry of readdirSync(join(ROOT, "src"), { recursive: true })) {
    const rel = `src/${String(entry).split(sep).join("/")}`;
    if (rel.startsWith("src/test/") || !/\.tsx?$/.test(rel)) continue;
    files[rel] = readFileSync(join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
  }
  return files;
}

/** The violations in a path -> text map, in path order. Fails closed: an empty
 *  corpus or a missing expected file is a violation, never a pass. */
function scan(files) {
  const paths = Object.keys(files).sort();
  if (paths.length === 0) return ["no source files scanned"];
  const out = [];
  for (const rel of OPEN_FILES) {
    if (!(rel in files)) out.push(`${rel}: missing from the scan`);
  }
  for (const rel of paths) {
    const text = files[rel];
    const masked = maskNonCode(text, rel.endsWith(".tsx"));
    const namesOpen = OPEN_IDENT.test(masked);
    if (OPEN_FILES.has(rel) && !namesOpen) {
      out.push(`${rel}: no longer names ptyOpen`);
    } else if (!OPEN_FILES.has(rel) && namesOpen) {
      out.push(`${rel}: names ptyOpen`);
    }
    if (rel !== OPEN_DECL && OPEN_COMMAND.test(text)) {
      out.push(`${rel}: names the pty_open command`);
    }
    if (!START_FILES.has(rel) && START_CALL.test(masked)) {
      out.push(`${rel}: calls startTerminalSession`);
    }
  }
  return out;
}

const files = corpus();
const VIEW = "src/features/scripts/TaskRunView.tsx";

test("only the session registry opens a PTY, and only the store starts a session", () => {
  assert.ok(Object.keys(files).length > 100, "the scan read src/");
  assert.ok(VIEW in files, `${VIEW} is in the scan`);
  assert.deepEqual(scan(files), []);
});

test("a ptyOpen call appended to a view is reported (in-memory mutation)", () => {
  const mutated = {
    ...files,
    [VIEW]: `${files[VIEW]}\nptyOpen("x", opts, () => undefined);\n`,
  };
  assert.deepEqual(scan(mutated), [`${VIEW}: names ptyOpen`]);
});

test("a startTerminalSession call appended to a view is reported (in-memory mutation)", () => {
  const mutated = {
    ...files,
    [VIEW]: `${files[VIEW]}\nstartTerminalSession("x", opts);\n`,
  };
  assert.deepEqual(scan(mutated), [`${VIEW}: calls startTerminalSession`]);
});

test("the command literal outside pty.ts is reported, a comment citing it is not", () => {
  const quoted = {
    ...files,
    [VIEW]: `${files[VIEW]}\nconst cmd = "pty_open";\n`,
  };
  assert.deepEqual(scan(quoted), [`${VIEW}: names the pty_open command`]);
  const cited = {
    ...files,
    [VIEW]: `${files[VIEW]}\n// pty_open is the backend's open\n`,
  };
  assert.deepEqual(scan(cited), []);
});

test("fails closed on an empty corpus or a missing expected file", () => {
  assert.deepEqual(scan({}), ["no source files scanned"]);
  const { [OPEN_CALLER]: _gone, ...rest } = files;
  assert.deepEqual(scan(rest), [`${OPEN_CALLER}: missing from the scan`]);
});
