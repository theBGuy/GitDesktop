// Holds a copy of the code in src-tauri/windows/hooks.nsh that deletes the app
// data in place of Tauri's uninstaller, whose `RmDir /r` empties the folders that
// junctions lead to. Only an uninstall shows whether that code is right, and no
// check here runs one. So after a change to it, repeat these in Windows Sandbox,
// then update the copy (OURS below):
// - a silent uninstall (`/S /DELETEAPPDATA`)
// - the same where a data folder is itself a read-only junction
// - by hand, with "Delete the application data" ticked, and without
// - an update, which keeps both folders
// - with the app running: OK, and Cancel, which deletes nothing
// - with a file in the app data held open by another program
// All but the second start with junctions in both data folders to folders
// outside. The files that a junction leads to must all be there afterwards.
// Where the app data was to be deleted, the app's registry key and both data
// folders must be gone, bar a held file and the folders above it.
// The finish page's hook is held as a copy too (PAGE below), since only a setup
// shows whether it is right. After a change to it, repeat these in the Sandbox:
// - the box is there and not ticked; ticked, it adds the entry; left alone, not
// - it is gone once the entry is there, and in a silent and a passive setup
// - an app that can't add the entry: one message, then the page goes on
// - a setup cancelled after it removed the old version takes out what is left:
//   the links' entry, each of the folder menu's three keys alone, and all
// Of the rest of the file only some lines are refused. Two things that stay
// unseen: a jump past one of our inserts, and an insert between a macro that
// opens an `${If}` and its end. Tauri's template is not looked at either.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const TAURI_DIR = fileURLToPath(new URL("../src-tauri/", import.meta.url));
const read = (name) => readFileSync(path.join(TAURI_DIR, name), "utf8");
const HOOK_FILE = "windows/hooks.nsh";

const VARIABLE = "Var GdDeleteAppData";
/** Our macros' code: no comments, no blank lines, no indent. */
const OURS = {
  GD_TAKE_DELETE_REQUEST: [
    "!pragma warning push",
    "!pragma warning error 6000",
    "StrCpy $GdDeleteAppData $DeleteAppDataCheckboxState",
    "StrCpy $DeleteAppDataCheckboxState 0",
    "!pragma warning pop",
  ],
  "GD_CLEAR_FOLDER folder": [
    'StrCpy $0 "${folder}" 2',
    '${If} $0 == "\\\\"',
    'StrCpy $0 "${folder}" "" 2',
    'StrCpy $0 "\\\\?\\UNC\\$0"',
    "${Else}",
    'StrCpy $0 "\\\\?\\${folder}"',
    "${EndIf}",
    "System::Call 'kernel32::GetFileAttributesW(w r0) i .r2'",
    "${If} $2 = -1",
    "${ElseIf} $2 & 0x400",
    "System::Call 'kernel32::SetFileAttributesW(w r0, i 0x80)'",
    "System::Call 'kernel32::RemoveDirectoryW(w r0)'",
    "${Else}",
    `System::Call 'kernel32::SetEnvironmentVariableW(w "GD_CLEAR", w r0) i .r2'`,
    "${If} $2 <> 0",
    `nsExec::Exec '"$SYSDIR\\cmd.exe" /d /v:off /c rd /s /q "%GD_CLEAR%"'`,
    "Pop $2",
    "${EndIf}",
    "${EndIf}",
    "System::Call 'kernel32::GetFileAttributesW(w r0) i .s'",
  ],
  GD_DELETE_APP_DATA: [
    "!pragma warning push",
    "!pragma warning error 6000",
    "${If} $GdDeleteAppData = 1",
    "${AndIf} $UpdateMode <> 1",
    'DeleteRegKey SHCTX "${MANUPRODUCTKEY}"',
    'DeleteRegKey /ifempty SHCTX "${MANUKEY}"',
    'DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"',
    'DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"',
    'DeleteRegKey /ifempty HKCU "${MANUKEY}"',
    "SetShellVarContext current",
    "Push $0",
    "Push $1",
    "Push $2",
    "${For} $1 1 10",
    "${If} $1 > 1",
    "Sleep 500",
    "${EndIf}",
    '!insertmacro GD_CLEAR_FOLDER "$APPDATA\\${BUNDLEID}"',
    '!insertmacro GD_CLEAR_FOLDER "$LOCALAPPDATA\\${BUNDLEID}"',
    "Pop $2",
    "Pop $0",
    "${If} $0 = -1",
    "${AndIf} $2 = -1",
    "${ExitFor}",
    "${EndIf}",
    "${Next}",
    `System::Call 'kernel32::SetEnvironmentVariableW(w "GD_CLEAR", p 0)'`,
    "Pop $2",
    "Pop $1",
    "Pop $0",
    "${EndIf}",
    "!pragma warning pop",
  ],
};
const CHANGED =
  "this code decides what an uninstall deletes: repeat the uninstall cases listed at the top of this test in Windows Sandbox, then update the copy in it";
/** Each hook of the template with the insert of ours that it holds. */
const HOOKS = {
  NSIS_HOOK_PREUNINSTALL: "!insertmacro GD_TAKE_DELETE_REQUEST",
  NSIS_HOOK_POSTUNINSTALL: "!insertmacro GD_DELETE_APP_DATA",
};
const OPENS =
  /^(\$\{(If(Not)?|Unless|Select|Switch|Do(While|Until)?|While|For(Each)?)\}|!if)/i;
const CLOSES = /^(\$\{(End\w+|Loop(While|Until)?|Next)\}|!endif)/i;
/** What a line outside our macros may not hold, bar the two inserts: our macros,
 *  what they delete, the request for it, and a delete that follows links. */
const OUR_BUSINESS = /GD_|APPDATA|BUNDLEID|MANU(PRODUCT)?KEY|rmdir\b.*\/r\b/i;
/** The lines that may name `$UpdateMode`, since all they do is read it. */
const READS = /^(\$\{(And|Or|Else)?If(Not)?\}|StrCmp|IntCmp) /i;

/** The hook file's macros, what stands outside them, and every line that NSIS
 *  could read in another way than this does. */
function split(source) {
  const found = [];
  const text = source.replaceAll("\r\n", "\n");
  if (/[^\t\n -~]/.test(text)) found.push("a character outside ASCII");

  const macros = new Map();
  const outside = [];
  let body = null;
  for (const line of text.split("\n").map((l) => l.trim())) {
    if (line.endsWith("\\")) found.push(`goes on in the next line: ${line}`);
    if (line.includes("/*")) found.push(`a block comment: ${line}`);
    if (/^["'`]?!macro/i.test(line)) {
      const head = /^!macro (\w+( \w+)*)$/.exec(line)?.[1];
      if (line === "!macroend" && body) body = null;
      else if (head && !body && !macros.has(head)) {
        body = [];
        macros.set(head, body);
      } else found.push(`an unexpected macro line: ${line}`);
    } else if (line !== "" && !/^[;#]/.test(line)) (body ?? outside).push(line);
  }
  if (body) found.push("a macro is not closed");
  return { found, macros, outside };
}

/** Everything wrong with the hook file's text; empty when it holds. */
function problems(source) {
  const { found, macros, outside } = split(source);
  if (outside.join("\n") !== VARIABLE)
    found.push(`not just "${VARIABLE}" outside the macros`);

  for (const [head, copy] of Object.entries(OURS)) {
    const now = macros.get(head) ?? [];
    const at = [...copy, ""].findIndex((line, i) => line !== (now[i] ?? ""));
    if (at !== -1)
      found.push(
        `${head}: ${CHANGED}. First difference: ${now[at] ?? "(end)"}`,
      );
  }
  for (const [hook, insert] of Object.entries(HOOKS)) {
    const lines = macros.get(hook) ?? [];
    if (lines.filter((l) => l === insert).length !== 1)
      found.push(`${hook} does not hold its insert once`);
    const above = lines.slice(0, lines.indexOf(insert));
    const count = (re) => above.filter((l) => re.test(l)).length;
    if (count(OPENS) !== count(CLOSES))
      found.push(`${hook} holds its insert in a block`);
  }
  for (const [head, lines] of macros) {
    if (Object.hasOwn(OURS, head)) continue;
    for (const line of lines.filter((l) => l !== HOOKS[head])) {
      if (OUR_BUSINESS.test(line))
        found.push(`${head} meddles with the delete: ${line}`);
      if (/\$UpdateMode/i.test(line) && !READS.test(line))
        found.push(`${head} may write $UpdateMode: ${line}`);
    }
  }
  return found;
}

const PAGE_HOOK = "NSIS_HOOK_PREFINISHPAGE";
/** The finish page's hook in the order of the file, each part under what it
 *  has to do. */
const PAGE = {
  "the page calls both functions": [
    "!pragma warning push",
    "!pragma warning error 6000",
    "Var GdFolderMenuBox",
    "!define MUI_PAGE_CUSTOMFUNCTION_SHOW GdShowFolderMenuBox",
    "!define MUI_PAGE_CUSTOMFUNCTION_LEAVE GdLeaveFolderMenuBox",
  ],
  "a box only without an entry, not ticked": [
    "Function GdShowFolderMenuBox",
    'StrCpy $GdFolderMenuBox ""',
    'ReadRegStr $0 HKCU "Software\\Classes\\Directory\\shell\\GitDesktop.FolderMenu\\command" ""',
    '${If} $0 == ""',
    "${NSD_CreateCheckbox} 120u 130u 195u 10u 'Add \"Open in GitDesktop\" to folder menus'",
    "Pop $GdFolderMenuBox",
    'SetCtlColors $GdFolderMenuBox "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"',
    "${If} ${IsHighContrastModeActive}",
    'System::Call \'UXTHEME::SetWindowTheme(p$GdFolderMenuBox,w" ",w" ")\'',
    "${EndIf}",
    "${EndIf}",
    "FunctionEnd",
  ],
  "the app adds the entry, for a ticked box alone": [
    "Function GdLeaveFolderMenuBox",
    '${If} $GdFolderMenuBox != ""',
    "${NSD_GetState} $GdFolderMenuBox $0",
    "${If} $0 = ${BST_CHECKED}",
    "ClearErrors",
    "ExecWait '\"$INSTDIR\\${MAINBINARYNAME}.exe\" --add-folder-menu' $0",
    "${If} ${Errors}",
    "${OrIf} $0 != 0",
    'MessageBox MB_OK|MB_ICONEXCLAMATION `Couldn\'t add "Open in GitDesktop" to folder menus. For more, see Settings > General in GitDesktop.`',
    "${EndIf}",
    "${EndIf}",
    "${EndIf}",
    "FunctionEnd",
  ],
  "a setup without an app looks for every entry": [
    "Function .onGUIEnd",
    'ReadRegStr $0 HKCU "Software\\Classes\\GitDesktop.GitHubLinks\\shell\\open\\command" ""',
    'ReadRegStr $1 HKCU "Software\\Classes\\Directory\\shell\\GitDesktop.FolderMenu\\command" ""',
    'ReadRegStr $2 HKCU "Software\\Classes\\Drive\\shell\\GitDesktop.FolderMenu\\command" ""',
    'ReadRegStr $3 HKCU "Software\\Classes\\Directory\\Background\\shell\\GitDesktop.FolderMenu\\command" ""',
    '${If} "$0$1$2$3" != ""',
    '${AndIfNot} ${FileExists} "$INSTDIR\\${MAINBINARYNAME}.exe"',
    "InitPluginsDir",
    'File "/oname=$PLUGINSDIR\\${MAINBINARYNAME}.exe" "${MAINBINARYSRCPATH}"',
    "ExecWait '\"$PLUGINSDIR\\${MAINBINARYNAME}.exe\" --give-back-links'",
    "${EndIf}",
    "FunctionEnd",
    "!pragma warning pop",
  ],
};

/** What the finish page's hook no longer does as its copy; null when it holds. */
function pageProblem(source) {
  const now = split(source).macros.get(PAGE_HOOK) ?? [];
  const copy = Object.entries(PAGE).flatMap(([part, lines]) =>
    lines.map((line) => [part, line]),
  );
  const at = copy.findIndex(([, line], i) => line !== now[i]);
  if (at !== -1) return `${copy[at][0]}, not: ${now[at] ?? "(end)"}`;
  return now.length === copy.length ? null : `more: ${now[copy.length]}`;
}

const isObject = (v) =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A JSON merge patch (RFC 7396), which is how Tauri lays a platform's config
 *  over the general one. */
function mergePatch(target, patch) {
  if (!isObject(patch)) return patch;
  const merged = isObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key];
    else merged[key] = mergePatch(merged[key], value);
  }
  return merged;
}

/** Everything wrong with where the hook file is named; empty when it holds. */
function configProblems(general, windows, exists = existsSync) {
  const found = [];
  if (general.bundle?.windows?.nsis?.installerHooks !== undefined)
    found.push("tauri.conf.json names a hook file too");
  const nsis = mergePatch(general, windows).bundle?.windows?.nsis;
  if (nsis?.installerHooks !== HOOK_FILE)
    found.push(`${HOOK_FILE} is not the hook file`);
  if (!exists(path.join(TAURI_DIR, HOOK_FILE)))
    found.push(`${HOOK_FILE} is missing`);
  if (nsis?.template !== undefined)
    found.push("a template of our own may not run the hooks");
  return found;
}

/** A hook file of nothing but our code: what the controls start from. */
const BARE = [
  VARIABLE,
  ...Object.entries(OURS).flatMap(([head, copy]) => [
    `!macro ${head}`,
    ...copy,
    "!macroend",
  ]),
  ...Object.entries(HOOKS).flatMap(([hook, insert]) => [
    `!macro ${hook}`,
    insert,
    "!macroend",
  ]),
];
const [PRE, POST] = Object.values(HOOKS);

/** BARE as a text, with the one line `from` replaced by the lines `to`. */
function edited(from, ...to) {
  assert.equal(BARE.filter((l) => l === from).length, 1, `not once: ${from}`);
  return BARE.flatMap((l) => (l === from ? to : [l])).join("\n");
}

test("the hook file holds our code as it stands in the copy", () => {
  assert.deepEqual(problems(read(HOOK_FILE)), []);
});

test("the Windows config alone names the hook file", () => {
  const general = JSON.parse(read("tauri.conf.json"));
  const windows = JSON.parse(read("tauri.windows.conf.json"));
  assert.deepEqual(configProblems(general, windows), []);

  const nsis = (settings) => ({ bundle: { windows: { nsis: settings } } });
  const named = nsis({ installerHooks: HOOK_FILE });
  const twice = "tauri.conf.json names a hook file too";
  const other = `${HOOK_FILE} is not the hook file`;
  const template = "a template of our own may not run the hooks";
  const own = nsis({ template: "own.nsi" });
  for (const [a, b, expected] of [
    [mergePatch(general, named), windows, [twice]],
    [general, {}, [other]],
    [general, nsis({ installerHooks: null }), [other]],
    [general, nsis({ installerHooks: "windows/none.nsh" }), [other]],
    [general, mergePatch(windows, own), [template]],
    [mergePatch(general, own), windows, [template]],
  ])
    assert.deepEqual(configProblems(a, b), expected);
  assert.deepEqual(
    configProblems(general, windows, () => false),
    [`${HOOK_FILE} is missing`],
  );
});

test("a file with any one line of our code gone fails", () => {
  assert.deepEqual(problems(BARE.join("\n")), []);
  for (const [i, line] of BARE.entries())
    assert.notDeepEqual(problems(BARE.toSpliced(i, 1).join("\n")), [], line);
});

/** BARE as a text, with one more macro of these lines after it. */
const withMacro = (name, ...lines) =>
  [...BARE, `!macro ${name}`, ...lines, "!macroend"].join("\n");

test("each of the edits listed here fails", () => {
  const clear = '!insertmacro GD_CLEAR_FOLDER "$APPDATA\\${BUNDLEID}"';
  const update = "${If} $UpdateMode <> 1";
  const tick = "StrCpy $DeleteAppDataCheckboxState 1";
  const macro = "!macro GD_DELETE_APP_DATA";
  const holds = "does not hold its insert once";
  const line = "an unexpected macro line";
  const meddles = "meddles with the delete";
  const profile = 'RmDir /r "$PROFILE"';
  const redefine = "!define /redef BUNDLEID x";
  for (const [source, expected] of [
    [edited(PRE, PRE, POST), meddles],
    [edited(PRE, POST, PRE), meddles],
    [edited(POST, PRE, POST), meddles],
    [edited(POST, POST, clear.replace(/".*"/, '"$PROFILE"')), meddles],
    [edited(POST, POST, clear.replace(/"$/, '\\"')), meddles],
    [edited(POST, POST, POST.toLowerCase()), meddles],
    [edited(POST, profile, POST), meddles],
    [edited(POST, POST, profile.toUpperCase()), meddles],
    [edited(PRE, PRE, tick), meddles],
    [edited(POST, "StrCpy $GdDeleteAppData 1", POST), meddles],
    [withMacro("NSIS_HOOK_POSTINSTALL", POST), meddles],
    [withMacro("NSIS_HOOK_PREFINISHPAGE", redefine), meddles],
    [withMacro("OTHER", "!define /redef MANUPRODUCTKEY x"), meddles],
    [withMacro("OTHER", 'DeleteRegKey HKCU "${MANUKEY}"'), meddles],
    [edited(PRE, 'Delete "$LOCALAPPDATA\\x\\*.json"', PRE), meddles],
    [edited(POST, "StrCpy $UpdateMode 0", POST), "may write $UpdateMode"],
    [edited(POST, "Pop $UpdateMode", POST), "may write $UpdateMode"],
    [edited(clear, "Push $0", "Pop $1", clear), CHANGED],
    [edited(clear, `;${clear}`), CHANGED],
    [edited(POST), holds],
    [edited(PRE, PRE, PRE), holds],
    [edited(POST, update, POST, "${EndIf}"), "in a block"],
    [edited(PRE, "!ifdef X", PRE, "!endif"), "in a block"],
    [edited(PRE, "${Unless} 1 = 1", "${Else}", PRE), "in a block"],
    [edited(PRE, PRE, "!macroend ; x"), line],
    [edited(PRE, PRE, "!MacroEnd"), line],
    [edited(PRE, PRE, '"!macroend"'), line],
    [edited(macro, "!MACRO GD_DELETE_APP_DATA"), line],
    [edited(macro, `${macro} ; x`), line],
    [edited(PRE, PRE, "!macroundef GD_DELETE_APP_DATA"), line],
    [edited(PRE, PRE, "!macroend", "!macro NSIS_HOOK_PREUNINSTALL"), line],
    [edited(PRE, "; a \\", PRE), "goes on in the next line"],
    [edited(PRE, "/*", PRE, "*/"), "a block comment"],
    [edited(VARIABLE, VARIABLE, "!define BUNDLEID x"), "outside the macros"],
    [edited(PRE, `; ${String.fromCharCode(0x2014)}`, PRE), "outside ASCII"],
    [edited(PRE, "; a\rStrCpy $0 1", PRE), "outside ASCII"],
  ]) {
    const found = problems(source).join("\n");
    assert.ok(found.includes(expected), `${expected}, not: ${found}`);
  }
});

test("other work in the hooks, other macros and CRLF pass", () => {
  const check = '!insertmacro CheckIfAppIsRunning "a.exe" "a"';
  const work = ["${If} $UpdateMode <> 1", check, "ExecWait a.exe", "${EndIf}"];
  const other = `
; Another macro.
!macro NSIS_HOOK_PREFINISHPAGE
  Function .onGUIEnd
    \${If} $0 != ""
      ExecWait '"$PLUGINSDIR\\a.exe" --word'
    \${EndIf}
    RMDir /REBOOTOK "$PLUGINSDIR"
  FunctionEnd
!macroend
`;
  for (const source of [edited(PRE, ...work, PRE), edited(POST, POST, ...work)])
    for (const text of [source + other, other + source])
      for (const end of ["\n", "\r\n"])
        assert.deepEqual(problems(text.replaceAll("\n", end)), []);
});

test("the finish page's hook stands as in the copy", () => {
  assert.equal(pageProblem(read(HOOK_FILE)), null);
});

test("each change to the finish page's hook fails, and says to what", () => {
  const source = read(HOOK_FILE);
  const [calls, box, adds, every] = Object.keys(PAGE);
  const word = "--add-folder-menu";
  const entry = 'GitDesktop.FolderMenu\\command" ""';
  const pop = "Pop $GdFolderMenuBox";
  for (const [from, to, part] of [
    ["!define MUI_PAGE_CUSTOMFUNCTION_SHOW", "!define X", calls],
    ["!define MUI_PAGE_CUSTOMFUNCTION_LEAVE", "!define X", calls],
    [pop, `${pop}\n\${NSD_Check} $GdFolderMenuBox`, box],
    ['${If} $0 == ""', '${If} $0 != ""', box],
    ['${If} $0 == ""', "${If} 1 = 1", box],
    [
      `$0 HKCU "Software\\Classes\\Directory\\shell\\${entry}`,
      "$0 HKCU x",
      box,
    ],
    ['StrCpy $GdFolderMenuBox ""', "", box],
    ["120u 130u", "120u 110u", box],
    ['${If} $GdFolderMenuBox != ""', "${If} 1 = 1", adds],
    ["$0 = ${BST_CHECKED}", "$0 <> ${BST_CHECKED}", adds],
    [word, "--add-folder-menus", adds],
    [`${word}' $0`, `${word}'`, adds],
    ["${OrIf} $0 != 0", "", adds],
    ["$0$1$2$3", "$1$2$3", every],
    ["$0$1$2$3", "$0$2$3", every],
    ["$0$1$2$3", "$0$1$3", every],
    ["$0$1$2$3", "$0$1$2", every],
    [
      `$1 HKCU "Software\\Classes\\Directory\\shell\\${entry}`,
      "$1 HKCU x",
      every,
    ],
    [`$2 HKCU "Software\\Classes\\Drive\\shell\\${entry}`, "$2 HKCU x", every],
    [
      `$3 HKCU "Software\\Classes\\Directory\\Background\\shell\\${entry}`,
      "$3 HKCU x",
      every,
    ],
    ["${AndIfNot}", "${OrIfNot}", every],
  ]) {
    assert.equal(source.split(from).length, 2, `not once: ${from}`);
    const found = pageProblem(source.replace(from, () => to));
    assert.ok(found?.startsWith(`${part}, not: `), `${to}: ${found}`);
  }

  const whole = Object.values(PAGE).flat();
  const page = (lines) => withMacro(PAGE_HOOK, ...lines);
  assert.equal(pageProblem(page(whole)), null);
  for (const [i, line] of whole.entries())
    assert.ok(pageProblem(page(whole.toSpliced(i, 1))), line);
  assert.equal(pageProblem(page([...whole, "Quit"])), "more: Quit");
  assert.ok(pageProblem(BARE.join("\n"))?.startsWith(calls), "no hook at all");
});
