// Pins the NSIS hook (src-tauri/installer/hooks.nsh) that clears the app data
// before Tauri's uninstaller runs `RmDir /r` over it, which would empty the
// folders that junctions lead to. The hook is read line by line into statements
// with the conditions they stand under, its helper macro expanded; a line this
// reader doesn't know is a violation, so new code in the hook can't pass
// unread. What it can't see: whether the hook compiles, how the uninstaller
// behaves, and whether Tauri's template still runs the hook.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const TAURI_DIR = fileURLToPath(new URL("../src-tauri/", import.meta.url));
const CONF = readFileSync(path.join(TAURI_DIR, "tauri.conf.json"), "utf8");

const MACRO = "NSIS_HOOK_PREUNINSTALL";
const HELPER = "GD_CLEAR_FOLDER";
const TICKED = "$DeleteAppDataCheckboxState = 1";
const NOT_UPDATING = "$UpdateMode <> 1";
const UNTICK = "StrCpy $DeleteAppDataCheckboxState 0";
const RUNNING_CHECK = `!insertmacro CheckIfAppIsRunning "$INSTDIR\\\${MAINBINARYNAME}.exe" "\${PRODUCTNAME}"`;
const FOLDERS = ["$APPDATA", "$LOCALAPPDATA"].map(
  (root) => `${root}\\\${BUNDLEID}`,
);
const exists = (folder) => `\${FileExists} "${folder}"`;
const LOOP = "For $1 1 10";
const PAUSE = "Sleep 500";
const LEAVE = "${ExitFor}";
const PUSHES = ["Push $0", "Push $1"];
const POPS = ["Pop $1", "Pop $0"];

const NETWORK = 'If $0 == "\\\\"';
const HAND_OVER = `System::Call 'kernel32::SetEnvironmentVariableW(w "GD_CLEAR", w r0)'`;
const RD = `nsExec::ExecToLog '"$SYSDIR\\cmd.exe" /d /v:off /c rd /s /q "%GD_CLEAR%"'`;
const FORGET = `System::Call 'kernel32::SetEnvironmentVariableW(w "GD_CLEAR", p 0)'`;

/** What clears one folder, in order: each line with the blocks around it. */
function clearing(folder) {
  const around = [[LOOP], [`If ${exists(folder)}`]];
  return [
    [`StrCpy $0 "${folder}" 2`],
    [`StrCpy $0 "${folder}" "" 2`, [NETWORK]],
    ['StrCpy $0 "\\\\?\\UNC\\$0"', [NETWORK]],
    [`StrCpy $0 "\\\\?\\${folder}"`, ["Else", NETWORK]],
    [HAND_OVER],
    [RD],
    ["Pop $0"],
  ].map(([line, ...own]) => ({ line, blocks: [...around, ...own] }));
}

/** The hook path the config names, or null. */
function hookPath(conf) {
  const named = JSON.parse(conf).bundle?.windows?.nsis?.installerHooks;
  return typeof named === "string" && named !== "" ? named : null;
}

/** The hook macro's lines, with the helper macro's put in where it is used. */
function linesOf(source) {
  const problems = [];
  const bodies = new Map([
    [`!macro ${MACRO}`, []],
    [`!macro ${HELPER} folder`, []],
  ]);
  const opened = [];
  let body = null;
  for (const [index, raw] of source.split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith(";")) continue;
    if (body === null && bodies.has(line)) {
      opened.push(line);
      body = bodies.get(line);
    } else if (body !== null && line === "!macroend") body = null;
    else if (body !== null) body.push(line);
    else problems.push(`line ${index + 1}: code outside the two macros`);
  }
  if (body !== null) problems.push("a macro is not closed");
  for (const name of bodies.keys()) {
    const times = opened.filter((line) => line === name).length;
    if (times !== 1) problems.push(`${name} stands ${times} times`);
  }
  const [hook, helper] = bodies.values();
  const use = `!insertmacro ${HELPER} "`;
  const lines = hook.flatMap((line) =>
    line.startsWith(use) && line.endsWith('"')
      ? helper.map((l) =>
          l.replaceAll("${folder}", () => line.slice(use.length, -1)),
        )
      : [line],
  );
  return { lines, problems };
}

/** The hook's statements, each with its line and the `${If}` and `${For}`
 *  blocks around it (a block is its opening lines, such as `If a`, `AndIf b`;
 *  the other arm of an `${If}` has `Else` before them). */
function statementsOf(source) {
  const { lines, problems } = linesOf(source);
  const statements = [];
  let blocks = [];
  for (const line of lines) {
    const [, word, rest] = /^\$\{(\w+)\} ?(.*)$/.exec(line) ?? [];
    const last = blocks.at(-1);
    if (["If", "IfNot", "For"].includes(word)) {
      blocks = [...blocks, [`${word} ${rest}`]];
    } else if (["AndIf", "AndIfNot", "OrIf"].includes(word)) {
      const opensBlock = statements.at(-1)?.blocks.at(-1) !== last;
      if (!last || !opensBlock) problems.push(`a stray ${line}`);
      else blocks = [...blocks.slice(0, -1), [...last, `${word} ${rest}`]];
    } else if (line === "${Else}") {
      if (!last?.[0].startsWith("If")) problems.push(`a stray ${line}`);
      else blocks = [...blocks.slice(0, -1), ["Else", ...last]];
    } else if (line === "${EndIf}" || line === "${Next}") {
      if (last?.[0].startsWith("For ") !== (word === "Next"))
        problems.push(`a stray ${line}`);
      blocks = blocks.slice(0, -1);
    } else {
      statements.push({ line, blocks });
    }
  }
  if (blocks.length > 0) problems.push("an open block");
  return { statements, problems };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Everything wrong with the hook's text; empty when it holds. */
function violations(source) {
  const foreign = /[^\x00-\x7f]/.exec(source);
  if (foreign) return [`a character outside ASCII at ${foreign.index}`];
  const { statements, problems } = statementsOf(source);

  const guard = [`If ${TICKED}`, `AndIf ${NOT_UPDATING}`];
  for (const { line, blocks } of statements) {
    if (!same(blocks[0], guard))
      problems.push(`runs without the tick or in an update: ${line}`);
  }
  /** Whether a statement stands in exactly these blocks inside the guard. */
  const under = (s, ...blocks) => same(s.blocks.slice(1), blocks);

  const known = [RUNNING_CHECK, UNTICK, PAUSE, LEAVE, FORGET].concat(
    PUSHES,
    POPS,
    FOLDERS.flatMap((folder) => clearing(folder).map((s) => s.line)),
  );
  for (const { line } of statements) {
    if (!known.includes(line)) problems.push(`unknown statement: ${line}`);
  }

  const inLoop = (s) => same(s.blocks[1], [LOOP]);
  const loopStart = statements.findIndex(inLoop);
  const loopEnd = statements.findLastIndex(inLoop);
  const first = statements.findIndex((s) => s.line === RD);
  const last = statements.findLastIndex((s) => s.line === RD);

  const check = statements.findIndex(
    (s) => s.line === RUNNING_CHECK && under(s),
  );
  if (check === -1 || (first !== -1 && check > first))
    problems.push("the running check does not come before the first rd");

  for (const folder of FOLDERS) {
    const own = [`If ${exists(folder)}`];
    const found = statements
      .filter((s) => inLoop(s) && same(s.blocks[2], own))
      .map((s) => ({ line: s.line, blocks: s.blocks.slice(1) }));
    if (!same(found, clearing(folder)))
      problems.push(`rd does not clear ${folder}`);
  }

  const pauses = statements.some(
    (s, i) => i < first && s.line === PAUSE && under(s, [LOOP], ["If $1 > 1"]),
  );
  if (!pauses) problems.push("no pause before another try");

  const bothGone = FOLDERS.map(
    (folder, i) => `${i === 0 ? "IfNot" : "AndIfNot"} ${exists(folder)}`,
  );
  const leaves = statements.filter((s) => s.line === LEAVE);
  if (
    leaves.length !== 1 ||
    statements.indexOf(leaves[0]) < last ||
    !under(leaves[0], [LOOP], bothGone)
  )
    problems.push("the loop does not end just when both folders are gone");

  /** The lines of a kind at the guard's own level, before or after the loop. */
  const atLevel = (kind, near) =>
    statements
      .filter((s, i) => under(s) && near(i) && kind.includes(s.line))
      .map((s) => s.line);
  if (
    !same(
      atLevel([FORGET], (i) => i > loopEnd),
      [FORGET],
    )
  )
    problems.push("the variable outlives the loop");

  const both = [...PUSHES, ...POPS];
  if (
    !same(
      atLevel(both, (i) => i < loopStart),
      PUSHES,
    ) ||
    !same(
      atLevel(both, (i) => i > loopEnd),
      POPS,
    )
  )
    problems.push("the registers are not put back");

  const eitherLeft = FOLDERS.map(
    (folder, i) => `${i === 0 ? "If" : "OrIf"} ${exists(folder)}`,
  );
  const unticks = statements.filter((s) => s.line === UNTICK);
  if (
    unticks.length !== 1 ||
    statements.indexOf(unticks[0]) < loopEnd ||
    !under(unticks[0], eitherLeft)
  )
    problems.push("the box is not unticked just when a folder is left");
  return problems;
}

const named = hookPath(CONF);
const HOOK =
  named && existsSync(path.join(TAURI_DIR, named))
    ? readFileSync(path.join(TAURI_DIR, named), "utf8").replace(/\r\n/g, "\n")
    : "";
const NOT_CLEARED = FOLDERS.map((folder) => `rd does not clear ${folder}`);

/** The hook with one text replaced; fails when the text isn't there once. */
function mutated(from, to, source = HOOK) {
  assert.equal(source.split(from).length, 2, `not there exactly once: ${from}`);
  return source.replace(from, () => to);
}

test("the config names a hook file that exists", () => {
  assert.equal(named, "installer/hooks.nsh");
  assert.ok(existsSync(path.join(TAURI_DIR, named)), `${named} is missing`);
  // Controls: a config without the entry, and one naming another file.
  const conf = JSON.parse(CONF);
  conf.bundle.windows.nsis = {};
  assert.equal(hookPath(JSON.stringify(conf)), null);
  conf.bundle.windows.nsis = { installerHooks: "installer/none.nsh" };
  const other = hookPath(JSON.stringify(conf));
  assert.ok(!existsSync(path.join(TAURI_DIR, other)));
});

test("the hook clears both app data folders without following a link", () => {
  assert.deepEqual(violations(HOOK), []);
});

test("an empty hook, a foreign character and another macro fail", () => {
  const missing = `!macro ${MACRO} stands 0 times`;
  assert.ok(violations("").includes(missing));
  const dash = String.fromCharCode(0x2014);
  assert.deepEqual(violations(`${dash}${HOOK}`), [
    "a character outside ASCII at 0",
  ]);
  assert.ok(
    violations(mutated(MACRO, "NSIS_HOOK_POSTUNINSTALL")).includes(missing),
  );
});

test("the tick and the update guard are both needed", () => {
  const lead = "runs without the tick or in an update: ";
  for (const [from, to] of [
    [`  \${AndIf} ${NOT_UPDATING}\n`, ""],
    [`\${AndIf} ${NOT_UPDATING}`, `\${OrIf} ${NOT_UPDATING}`],
    [`\${If} ${TICKED}`, "${If} $DeleteAppDataCheckboxState = 0"],
  ]) {
    const found = violations(mutated(from, to));
    assert.ok(found.length > 0 && found.every((v) => v.startsWith(lead)), to);
  }
});

test("the running check comes before the first rd", () => {
  const problem = "the running check does not come before the first rd";
  const without = mutated(`    ${RUNNING_CHECK}\n`, "");
  assert.deepEqual(violations(without), [problem]);
  const late = mutated(
    "    ${Next}\n",
    `    \${Next}\n    ${RUNNING_CHECK}\n`,
    without,
  );
  assert.deepEqual(violations(late), [problem]);
});

test("each folder goes to rd, with no separator at its end", () => {
  for (const [i, folder] of FOLDERS.entries()) {
    const use = `!insertmacro ${HELPER} "${folder}"`;
    assert.deepEqual(violations(mutated(`      ${use}\n`, "")), [
      NOT_CLEARED[i],
    ]);
    const separator = violations(mutated(use, `${use.slice(0, -1)}\\"`));
    assert.ok(separator.includes(NOT_CLEARED[i]));
    const followed = `RmDir /r "${folder}"`;
    assert.deepEqual(violations(mutated(use, followed)), [
      `unknown statement: ${followed}`,
      NOT_CLEARED[i],
    ]);
  }
});

test("the path gets its prefix, also on a network share", () => {
  const drive = 'StrCpy $0 "\\\\?\\${folder}"';
  const share = 'StrCpy $0 "\\\\?\\UNC\\$0"';
  for (const [from, to] of [
    [drive, 'StrCpy $0 "${folder}"'],
    [share, 'StrCpy $0 "\\\\?\\$0"'],
  ]) {
    const found = violations(mutated(from, to));
    assert.ok(found.some((v) => v.startsWith("unknown statement: ")));
    for (const problem of NOT_CLEARED) assert.ok(found.includes(problem));
  }
  for (const [from, to] of [
    [`      ${share}\n`, ""],
    ['      StrCpy $0 "${folder}" "" 2\n', ""],
    ['${If} $0 == "\\\\"', '${If} $0 != "\\\\"'],
    [`    \${Else}\n`, ""],
  ]) {
    assert.deepEqual(violations(mutated(from, to)), NOT_CLEARED);
  }
});

test("the path reaches cmd as a variable, which the hook then removes", () => {
  const written = RD.replace("%GD_CLEAR%", () => "$0");
  const delayed = RD.replace(" /v:off", () => "");
  for (const other of [written, delayed]) {
    assert.notEqual(other, RD);
    const found = violations(mutated(RD, other));
    assert.ok(found.includes(`unknown statement: ${other}`));
    for (const problem of NOT_CLEARED) assert.ok(found.includes(problem));
  }
  assert.deepEqual(violations(mutated(`    ${HAND_OVER}\n`, "")), NOT_CLEARED);
  const late = mutated(
    `    ${HAND_OVER}\n    ${RD}\n`,
    `    ${RD}\n    ${HAND_OVER}\n`,
  );
  assert.deepEqual(violations(late), NOT_CLEARED);
  assert.deepEqual(violations(mutated(`    ${FORGET}\n`, "")), [
    "the variable outlives the loop",
  ]);
});

test("rd is tried again, ten times at most, half a second apart", () => {
  const pause = "no pause before another try";
  const leave = "the loop does not end just when both folders are gone";
  const bound = "$1 1 10\n";
  for (const other of ["$1 1 1\n", "$1 1 1000\n", "$0 1 10\n"]) {
    const found = violations(mutated(bound, other));
    for (const problem of [...NOT_CLEARED, pause, leave])
      assert.ok(found.includes(problem), `${other}: ${problem}`);
  }
  const once = violations(
    mutated("    ${Next}\n", "", mutated(`    \${For} ${bound}`, "")),
  );
  for (const problem of [...NOT_CLEARED, pause, leave])
    assert.ok(once.includes(problem), problem);

  assert.deepEqual(violations(mutated(`        ${PAUSE}\n`, "")), [pause]);
  assert.deepEqual(violations(mutated("$1 > 1\n", "$1 > 9\n")), [pause]);
  assert.deepEqual(violations(mutated(PAUSE, "Sleep 0")), [
    "unknown statement: Sleep 0",
    pause,
  ]);

  assert.deepEqual(violations(mutated(`        ${LEAVE}\n`, "")), [leave]);
  assert.deepEqual(violations(mutated("${AndIfNot}", "${OrIf}")), [leave]);
  const second = `      \${AndIfNot} ${exists(FOLDERS[1])}\n`;
  assert.deepEqual(violations(mutated(second, "")), [leave]);
});

test("the registers are saved before the loop and put back after it", () => {
  const problem = "the registers are not put back";
  const pushes = "    Push $0\n    Push $1\n";
  const pops = "    Pop $1\n    Pop $0\n";
  const open = "    ${For} $1 1 10\n";
  const close = "    ${Next}\n";
  for (const wrong of [
    mutated("    Push $1\n", ""),
    mutated(pops, ""),
    mutated(pops, "    Pop $0\n    Pop $1\n"),
    mutated(close, close + pushes, mutated(pushes, "")),
    mutated(open, pops + open, mutated(pops, "")),
  ]) {
    assert.deepEqual(violations(wrong), [problem]);
  }
  // nsExec leaves its result on the stack, above the saved registers.
  const result = mutated(`${RD}\n    Pop $0\n`, `${RD}\n`);
  assert.deepEqual(violations(result), NOT_CLEARED);
});

test("the box is unticked once, when a folder is left", () => {
  const problem = "the box is not unticked just when a folder is left";
  const second = `    \${OrIf} ${exists(FOLDERS[1])}\n`;
  for (const wrong of [
    mutated(`      ${UNTICK}\n`, ""),
    mutated(second, ""),
    mutated(second, second.replace("OrIf", "AndIf")),
    mutated(`    ${RUNNING_CHECK}\n`, `    ${UNTICK}\n    ${RUNNING_CHECK}\n`),
  ]) {
    assert.deepEqual(violations(wrong), [problem]);
  }
});
