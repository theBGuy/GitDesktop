// Pins the terminal lifetime invariant: a view mount never opens a process.
// The backend's open has one frontend declaration (src/lib/pty.ts) and one
// caller, the terminal session registry (src/features/terminal/sessions.ts), and
// a session starts only from the registry, the task store, or the agent-shell
// module (allowed, not required). A view that opened a PTY, or started a
// session, from an effect would re-run a process in whatever folder it mounted
// in; this scan fails it. The backend's close of every PTY has one frontend
// home too, the registry, so no other module bypasses its page-load latch or
// its read of what was running. A task run's close has one owner too: the
// task store calls the registry's stop in exactly one place (its `stopRun`),
// so no second path restores the run or toasts its failure.
//
// CONTRACT. It reads masked source (comments and string text blanked) under
// src/, src/test/ excluded, and runs nothing. It keys on the identifier
// `ptyOpen`, so an aliased import or a bare reference outside the two files
// fails too. It matches the backend command against every string-literal chunk
// the mask yields, a quoted string or a static chunk of a template literal, so
// `pty_open${x}` is reported, while a comment or JSX text citing it passes. A
// name assembled from pieces none of which is the whole name, or a call
// reached through a computed property or re-export under another name, is out
// of its sight. A session start is matched in call form
// (`startTerminalSession(`), so a start passed around by reference is out of
// its sight too. The `pty_close_all` command is matched the same way as
// `pty_open`, as a whole string literal anywhere but the registry, with the
// same blind spots. The task store's stop is counted in
// call form (`stopTerminalSession(`) through the same mask and must appear
// exactly once there, inside the body of its one `function stopRun` declaration
// (the first `{` after its parameter list to its matching `}`); a stop passed
// around by reference or reached under another name is out of its sight, and a
// `stopRun` written as an arrow or a method fails it (no declaration found).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { literalStrings, maskNonCode, matchBrace } from "./lib/ts-mask.mjs";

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
const OPEN_COMMAND = "pty_open";
const CLOSE_ALL_COMMAND = "pty_close_all";
const START_CALL = /(?<![\w$])startTerminalSession\s*\(/;
const TASK_STORE = "src/lib/stores/taskRun.ts";
const STOP_CALL = /(?<![\w$])stopTerminalSession\s*\(/g;
const STOP_RUN_DECL = /(?<![\w$.])function\s+stopRun\s*\(/g;

/** The [start, end] of `function stopRun`'s body in masked text, or a
 *  violation string when there is not exactly one such declaration. */
function stopRunBody(masked) {
  const decls = [...masked.matchAll(STOP_RUN_DECL)];
  if (decls.length !== 1) {
    return `declares function stopRun ${decls.length} times, not once`;
  }
  const params = decls[0].index + decls[0][0].length - 1;
  const paramsEnd = matchBrace(masked, params);
  const open = paramsEnd < 0 ? -1 : masked.indexOf("{", paramsEnd);
  const close = open < 0 ? -1 : matchBrace(masked, open);
  if (close < 0) return "has a stopRun whose body could not be read";
  return [open, close];
}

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
  for (const rel of [...OPEN_FILES, TASK_STORE]) {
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
    const literals = literalStrings(text, masked);
    if (rel !== OPEN_DECL && literals.includes(OPEN_COMMAND)) {
      out.push(`${rel}: names the pty_open command`);
    }
    if (rel !== OPEN_CALLER && literals.includes(CLOSE_ALL_COMMAND)) {
      out.push(`${rel}: names the pty_close_all command`);
    }
    if (!START_FILES.has(rel) && START_CALL.test(masked)) {
      out.push(`${rel}: calls startTerminalSession`);
    }
    if (rel === TASK_STORE) {
      const stops = [...masked.matchAll(STOP_CALL)];
      const body = stopRunBody(masked);
      if (stops.length !== 1) {
        out.push(
          `${rel}: calls stopTerminalSession ${stops.length} times, not once`,
        );
      } else if (typeof body === "string") {
        out.push(`${rel}: ${body}`);
      } else if (stops[0].index < body[0] || stops[0].index > body[1]) {
        out.push(`${rel}: calls stopTerminalSession outside stopRun`);
      }
    }
  }
  return out;
}

const files = corpus();
const VIEW = "src/features/scripts/TaskRunView.tsx";

test("only the session registry opens a PTY or closes them all; only the registry, task store and agent-shell module start a session", () => {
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
  for (const call of [
    `invoke("pty_open", { id: "x" });`,
    "invoke('pty_open', { id: 'x' });",
    "invoke(`pty_open`, { id: `x` });",
    // A static chunk of an interpolated template counts: the guard fails closed.
    "invoke(`pty_open${suffix}`, { id: `x` });",
  ]) {
    const quoted = { ...files, [VIEW]: `${files[VIEW]}\n${call}\n` };
    assert.deepEqual(scan(quoted), [`${VIEW}: names the pty_open command`]);
  }
  for (const comment of [
    `// "pty_open" is the backend's open`,
    `/* invoke("pty_open") lives in pty.ts */`,
  ]) {
    const cited = { ...files, [VIEW]: `${files[VIEW]}\n${comment}\n` };
    assert.deepEqual(scan(cited), []);
  }
});

const INSTALL = "src/features/updates/install.ts";

test("the close-all command literal outside the registry is reported, a comment citing it is not (in-memory mutation)", () => {
  assert.ok(INSTALL in files, `${INSTALL} is in the scan`);
  const mutated = {
    ...files,
    [INSTALL]: `${files[INSTALL]}\nawait invoke<void>("pty_close_all");\n`,
  };
  assert.deepEqual(scan(mutated), [
    `${INSTALL}: names the pty_close_all command`,
  ]);
  const cited = {
    ...files,
    [INSTALL]: `${files[INSTALL]}\n// "pty_close_all" lives in the registry\n`,
  };
  assert.deepEqual(scan(cited), []);
});

test("a second stopTerminalSession call in the task store is reported, a comment citing it is not (in-memory mutation)", () => {
  assert.ok(TASK_STORE in files, `${TASK_STORE} is in the scan`);
  const mutated = {
    ...files,
    [TASK_STORE]: `${files[TASK_STORE]}\nvoid stopTerminalSession(taskPtyId(run));\n`,
  };
  assert.deepEqual(scan(mutated), [
    `${TASK_STORE}: calls stopTerminalSession 2 times, not once`,
  ]);
  const cited = {
    ...files,
    [TASK_STORE]: `${files[TASK_STORE]}\n// stopTerminalSession(id) belongs to stopRun\n`,
  };
  assert.deepEqual(scan(cited), []);
});

test("the one stopTerminalSession call moved out of stopRun is reported (in-memory mutation)", () => {
  const CALL = "stopTerminalSession(taskPtyId(run))";
  const text = files[TASK_STORE];
  assert.equal(text.split(CALL).length, 2, "stopRun's call is spelled once");
  const mutated = {
    ...files,
    [TASK_STORE]: `${text.replace(CALL, () => "stopOutside(run)")}\nfunction stopOutside(run: ActiveRun) {\n  return ${CALL};\n}\n`,
  };
  assert.deepEqual(scan(mutated), [
    `${TASK_STORE}: calls stopTerminalSession outside stopRun`,
  ]);
  const renamed = {
    ...files,
    [TASK_STORE]: text.replace(/function stopRun\(/, () => "function haltRun("),
  };
  assert.deepEqual(scan(renamed), [
    `${TASK_STORE}: declares function stopRun 0 times, not once`,
  ]);
});

test("fails closed on an empty corpus or a missing expected file", () => {
  assert.deepEqual(scan({}), ["no source files scanned"]);
  const { [OPEN_CALLER]: _gone, ...rest } = files;
  assert.deepEqual(scan(rest), [`${OPEN_CALLER}: missing from the scan`]);
  const { [TASK_STORE]: _store, ...noStore } = files;
  assert.deepEqual(scan(noStore), [`${TASK_STORE}: missing from the scan`]);
});
