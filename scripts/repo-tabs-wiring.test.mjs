// Pins the repository tabs' wiring that no component test reaches: the Projects
// panel's cards and table rows don't render under jsdom, and no test mounts App.
// - ProjectsBoardPanel.tsx: `isNavChord` is a `||` of `chord === navBindings.get(…)`
//   over exactly go-back, go-forward, next-repo-tab and previous-repo-tab, with
//   `navBindings` read from `useEffectiveBindings()`; onTableKeyDown's Alt swallow
//   returns on `isNavChord(chord)` before its `preventDefault()`, under exactly
//   the conjuncts `shift === undefined`, `chord !== null` and `isNavChord(chord)`
//   (any order: a nav chord passes on a roadmap too, and only a date chord
//   stops), and onBoardKeyDown returns on it, at its body's top level, before its
//   Alt swallow. onTableKeyDown holds exactly once, as the formatter prints it,
//   `const shift = chord === null || roadmapView === null ? undefined :
//   SHIFT_CHORDS[chord];`, which the `shift === undefined` conjunct rests on,
//   and no other `const`, `let` or `var` named shift anywhere in its body.
//   Those are the spellings this pin covers; a shift bound another way (a
//   parameter, a destructuring) is not chased.
// - App.tsx: `import "@/lib/repo-tabs/subscribe";` is the statement directly after
//   `import "@/lib/last-checkout/subscribe";`; App's first early return (the
//   startup gate) has `!tabsLoaded` as one of its `||` terms, and
//   `const tabsLoaded = useRepoTabsLoaded();` sits in App's body ahead of it;
//   `<RepoTabStrip />` is the root column's first child, directly before the
//   `view === "welcome"` line; `<RepoTabActions />` and `<HiddenTabWatchers />` each
//   appear once in the file, inside App's body with only the `return (` paren open
//   around them, so no `{…}` holds either.
// Code is read with comments and string text blanked (ids are read back from the
// raw text at the same offsets), CRLF folded to LF. Not covered: what the pinned
// code does once more is written around it (a conjunct that is always false, a
// `return` that a wrapper drops, a ternary written straight after `return`), and a
// decoy `useRepoTabsLoaded` defined in App.tsx. Each check fails closed on a shape
// it can't find, and each has an in-memory mutant below that must turn it red.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { maskNonCode, matchBrace } from "./lib/ts-mask.mjs";

const PANEL = "src/features/projects/ProjectsBoardPanel.tsx";
const APP = "src/App.tsx";
const NAV_IDS = ["go-back", "go-forward", "next-repo-tab", "previous-repo-tab"];
const TABLE_NAV_CONJUNCTS = [
  "chord !== null",
  "isNavChord(chord)",
  "shift === undefined",
].sort();
// `shift === undefined` stands for "not a date chord on a roadmap" only while
// shift is declared undefined off a roadmap.
const SHIFT_DECL =
  "    const shift =\n      chord === null || roadmapView === null ? undefined : SHIFT_CHORDS[chord];\n";

const read = (rel) =>
  readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );

function mask(rel, raw) {
  try {
    return { masked: maskNonCode(raw, true) };
  } catch (err) {
    return { problem: `${rel}: unreadable (${err.message})` };
  }
}

/** A function's body in masked text: the offsets just inside its braces. */
function fnBody(masked, head) {
  const m = head.exec(masked);
  if (m === null) return null;
  const open = m.index + m[0].length - 1;
  const close = matchBrace(masked, open);
  return close < 0 ? null : { from: open + 1, to: close };
}

/** Offsets of each match of sticky `re` directly in `body`, at no nesting. */
function topLevel(masked, body, re) {
  const found = [];
  let depth = 0;
  for (let i = body.from; i < body.to; i++) {
    const c = masked[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0) {
      re.lastIndex = i;
      const m = re.exec(masked);
      if (m !== null && m.index === i) found.push(i);
    }
  }
  return found;
}

/** `text` split at `op` where it sits at no nesting, each part trimmed. */
function splitTop(text, op) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && text.startsWith(op, i)) {
      parts.push(text.slice(start, i).trim());
      start = i + op.length;
      i += op.length - 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** The `if (…)` statement at `at`: its condition and its consequent's text. */
function ifStatement(masked, at) {
  const condOpen = masked.indexOf("(", at);
  const condClose = matchBrace(masked, condOpen);
  let i = condClose + 1;
  while (/\s/.test(masked[i])) i++;
  const end =
    masked[i] === "{" ? matchBrace(masked, i) + 1 : masked.indexOf(";", i) + 1;
  return {
    cond: masked.slice(condOpen + 1, condClose),
    then: masked.slice(i, end).trim(),
    thenFrom: i,
    thenTo: end,
  };
}

/** Whether `if (…)` at `at` is `if (… && isNavChord(chord) && …) return;`. */
function returnsOnNavChord(masked, at) {
  const { cond, then } = ifStatement(masked, at);
  return (
    then === "return;" &&
    splitTop(cond, "||").length === 1 &&
    splitTop(cond, "&&").some((c) => /^isNavChord\(\s*chord\s*\)$/.test(c))
  );
}

const ALT_SWALLOW =
  /if\s*\(\s*e\.altKey\s*&&\s*ALT_SWALLOWED_KEYS\.has\(\s*e\.key\s*\)\s*\)/y;

function panelProblems(raw) {
  const { masked, problem } = mask(PANEL, raw);
  if (problem) return [problem];
  const problems = [];

  const heads = [
    ...masked.matchAll(
      /\bconst isNavChord\s*=\s*\(\s*chord\s*:\s*string\s*\)\s*=>/g,
    ),
  ];
  if (heads.length !== 1)
    problems.push(`${PANEL}: ${heads.length} isNavChord definitions, not one`);
  else {
    const from = heads[0].index + heads[0][0].length;
    let depth = 0;
    let end = -1;
    for (let i = from; i < masked.length && end < 0; i++) {
      const c = masked[i];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      else if (c === ";" && depth === 0) end = i;
    }
    const ids = [];
    let at = from;
    const terms = end < 0 ? [] : splitTop(masked.slice(from, end), "||");
    for (const term of terms) {
      const start = masked.indexOf(term, at);
      at = start + term.length;
      const m = /^chord\s*===\s*navBindings\.get\(\s*(["'])(\s*)\1\s*\)$/.exec(
        term,
      );
      if (m === null) {
        problems.push(
          `${PANEL}: an isNavChord term is not chord === navBindings.get("…")`,
        );
        continue;
      }
      const lit = start + term.indexOf(m[1]) + 1;
      ids.push(raw.slice(lit, lit + m[2].length));
    }
    if (JSON.stringify([...ids].sort()) !== JSON.stringify(NAV_IDS))
      problems.push(
        `${PANEL}: isNavChord compares ${JSON.stringify(ids)}, not ${NAV_IDS.join(", ")}`,
      );
  }
  if (
    [
      ...masked.matchAll(
        /\bconst navBindings\s*=\s*useEffectiveBindings\(\s*\);/g,
      ),
    ].length !== 1
  )
    problems.push(
      `${PANEL}: navBindings is not read from useEffectiveBindings()`,
    );

  const table = fnBody(masked, /\bfunction onTableKeyDown\s*\([^)]*\)\s*\{/);
  const tableBody = table === null ? "" : masked.slice(table.from, table.to);
  if (tableBody.split(SHIFT_DECL).length - 1 !== 1)
    problems.push(
      `${PANEL}: onTableKeyDown does not declare shift exactly once as ${SHIFT_DECL.trim()}`,
    );
  const shiftDecls = tableBody.match(/\b(?:const|let|var)\s+shift\b/g)?.length;
  if (shiftDecls !== 1)
    problems.push(
      `${PANEL}: onTableKeyDown declares shift ${shiftDecls ?? 0} times, not once`,
    );
  const tableSwallow =
    table === null ? [] : topLevel(masked, table, ALT_SWALLOW);
  if (tableSwallow.length !== 1)
    problems.push(`${PANEL}: onTableKeyDown has no single Alt swallow`);
  else {
    const { thenFrom, thenTo } = ifStatement(masked, tableSwallow[0]);
    const block = { from: thenFrom + 1, to: thenTo - 1 };
    const prevent = topLevel(masked, block, /e\.preventDefault\(\s*\)/y);
    const nav = topLevel(masked, block, /if\s*\(/y).filter((at) =>
      returnsOnNavChord(masked, at),
    );
    if (prevent.length === 0 || nav.length === 0 || nav[0] > prevent[0])
      problems.push(
        `${PANEL}: onTableKeyDown's Alt swallow does not return on isNavChord(chord) before its preventDefault()`,
      );
    else {
      const conjuncts = splitTop(ifStatement(masked, nav[0]).cond, "&&")
        .map((c) => c.replace(/\s+/g, " "))
        .sort();
      if (JSON.stringify(conjuncts) !== JSON.stringify(TABLE_NAV_CONJUNCTS))
        problems.push(
          `${PANEL}: onTableKeyDown's nav return is not exactly ${TABLE_NAV_CONJUNCTS.join(" && ")} (got ${conjuncts.join(" && ")})`,
        );
    }
  }

  const board = fnBody(masked, /\bfunction onBoardKeyDown\s*\([^)]*\)\s*\{/);
  const boardSwallow =
    board === null ? [] : topLevel(masked, board, ALT_SWALLOW);
  if (boardSwallow.length !== 1)
    problems.push(`${PANEL}: onBoardKeyDown has no single Alt swallow`);
  else {
    const nav = topLevel(masked, board, /if\s*\(/y).filter(
      (at) => at < boardSwallow[0] && returnsOnNavChord(masked, at),
    );
    if (nav.length === 0)
      problems.push(
        `${PANEL}: onBoardKeyDown does not return on isNavChord(chord) before its Alt swallow`,
      );
  }
  return problems;
}

/** Offset of App's first top-level `if` whose statement holds a `return`. */
function firstEarlyReturn(masked, body) {
  for (const at of topLevel(masked, body, /\bif\s*\(/y)) {
    if (/\breturn\b/.test(ifStatement(masked, at).then)) return at;
  }
  return -1;
}

/** Offsets in `raw` where `text` starts as code (not inside a comment). */
function codeAt(raw, masked, text, maskedLead) {
  const found = [];
  for (let i = raw.indexOf(text); i >= 0; i = raw.indexOf(text, i + 1))
    if (masked.startsWith(maskedLead, i)) found.push(i);
  return found;
}

/** The next offset after `i` that is neither blank nor an emptied `{ }`. */
function nextCode(masked, i) {
  for (;;) {
    while (/\s/.test(masked[i])) i++;
    const m = /^\{\s*\}/.exec(masked.slice(i, i + 4000));
    if (m === null) return i;
    i += m[0].length;
  }
}

/** The brackets still open at `at`, counted from the start of `body`. */
function openAt(masked, body, at) {
  const stack = [];
  for (let i = body.from; i < at; i++) {
    const c = masked[i];
    if (c === "(" || c === "[" || c === "{") stack.push(c);
    else if (c === ")" || c === "]" || c === "}") stack.pop();
  }
  return stack.join("");
}

function appProblems(raw) {
  const { masked, problem } = mask(APP, raw);
  if (problem) return [problem];
  const problems = [];

  const LAST = 'import "@/lib/last-checkout/subscribe";';
  const TABS = 'import "@/lib/repo-tabs/subscribe";';
  const last = codeAt(raw, masked, LAST, 'import "');
  const tabs = codeAt(raw, masked, TABS, 'import "');
  if (last.length !== 1 || tabs.length !== 1)
    problems.push(
      `${APP}: imports the last-checkout and tab subscribers ${last.length} and ${tabs.length} times, not once each`,
    );
  else if (nextCode(masked, last[0] + LAST.length) !== tabs[0])
    problems.push(
      `${APP}: the tab subscriber is not the import directly after the last-checkout one`,
    );

  const body = fnBody(masked, /\bfunction App\s*\(\s*\)\s*\{/);
  if (body === null) return [...problems, `${APP}: no readable App body`];
  const gate = firstEarlyReturn(masked, body);
  if (gate < 0) problems.push(`${APP}: App has no startup gate`);
  else if (
    !splitTop(ifStatement(masked, gate).cond, "||").includes("!tabsLoaded")
  )
    problems.push(`${APP}: the startup gate has no \`!tabsLoaded\` term`);
  const decl = topLevel(
    masked,
    body,
    /const\s+tabsLoaded\s*=\s*useRepoTabsLoaded\(\s*\)\s*;/y,
  );
  if (decl.length !== 1)
    problems.push(
      `${APP}: tabsLoaded is not read once from useRepoTabsLoaded()`,
    );
  else if (gate >= 0 && decl[0] > gate)
    problems.push(`${APP}: useRepoTabsLoaded() comes after the startup gate`);
  if (
    !/import\s*\{[^}]*\buseRepoTabsLoaded\b[^}]*\}\s*from\s*"@\/lib\/repo-tabs\/hooks";/.test(
      raw,
    )
  )
    problems.push(
      `${APP}: useRepoTabsLoaded is not imported from the tab hooks`,
    );

  const ROOT = '<div className="flex h-screen flex-col overflow-clip">';
  const root = codeAt(raw, masked, ROOT, "<div");
  if (root.length !== 1)
    problems.push(`${APP}: ${root.length} root columns, not one`);
  else {
    const first = nextCode(masked, root[0] + ROOT.length);
    const strip = /<RepoTabStrip\s*\/>/y;
    strip.lastIndex = first;
    const m = strip.exec(masked);
    if (m === null)
      problems.push(
        `${APP}: <RepoTabStrip /> is not the root column's first child`,
      );
    else if (
      !raw.startsWith(
        '{view === "welcome"',
        nextCode(masked, first + m[0].length),
      )
    )
      problems.push(
        `${APP}: the \`view === "welcome"\` line does not follow <RepoTabStrip />`,
      );
  }
  if ([...masked.matchAll(/<RepoTabStrip\b/g)].length !== 1)
    problems.push(`${APP}: <RepoTabStrip /> is not mounted once`);
  for (const name of ["RepoTabActions", "HiddenTabWatchers"]) {
    const mounts = [...masked.matchAll(new RegExp(`<${name}\\s*\\/>`, "g"))];
    if (
      mounts.length !== 1 ||
      [...masked.matchAll(new RegExp(`<${name}\\b`, "g"))].length !== 1
    )
      problems.push(
        `${APP}: <${name} /> is mounted ${mounts.length} times, not once`,
      );
    else {
      const at = mounts[0].index;
      const open =
        at > body.from && at < body.to ? openAt(masked, body, at) : "";
      if (open !== "(")
        problems.push(
          `${APP}: <${name} /> is not a plain child of App's returned tree`,
        );
    }
  }
  return problems;
}

const panel = read(PANEL);
const app = read(APP);

test("the board lets the nav chords through at both swallow sites", () => {
  assert.deepEqual(panelProblems(panel), []);
});

test("App wires the tab subscriber, the startup gate, the strip and the actions", () => {
  assert.deepEqual(appProblems(app), []);
});

// NEGATIVE CONTROLS, each a mutation of the real file's text in memory.
const mutate = (text, from, to) => {
  assert.equal(text.split(from).length - 1, 1, from);
  return text.split(from).join(to);
};
const expectRed = (check, cases) => {
  for (const [name, mutant, expected] of cases) {
    const problems = check(mutant);
    assert.ok(
      problems.some((p) => expected.test(p)),
      `${name}: ${JSON.stringify(problems)}`,
    );
  }
};

const term = (id) => `    chord === navBindings.get("${id}") ||\n`;
const TABLE_CHECK =
  "      if (shift === undefined && chord !== null && isNavChord(chord)) return;\n";
const CARD_CHECK =
  "    if (chord !== null && hasChordModifier(e) && isNavChord(chord)) return;\n";

test("each board wiring loss fails the pin", () => {
  const ids = /isNavChord compares/;
  expectRed(panelProblems, [
    ["go-back dropped", mutate(panel, term("go-back"), ""), ids],
    ["go-forward dropped", mutate(panel, term("go-forward"), ""), ids],
    ["next-repo-tab dropped", mutate(panel, term("next-repo-tab"), ""), ids],
    [
      "previous-repo-tab dropped",
      mutate(
        panel,
        ' ||\n    chord === navBindings.get("previous-repo-tab");',
        ";",
      ),
      ids,
    ],
    [
      "go-back commented out",
      mutate(panel, term("go-back"), `    // ${term("go-back").trimStart()}`),
      ids,
    ],
    [
      "an id respelled",
      mutate(panel, term("next-repo-tab"), term("next-tab")),
      ids,
    ],
    [
      "the table row's check dropped",
      mutate(panel, TABLE_CHECK, ""),
      /onTableKeyDown's Alt swallow does not return/,
    ],
    [
      "the table row's check after its preventDefault",
      mutate(
        panel,
        `${TABLE_CHECK}      e.preventDefault();\n`,
        `      e.preventDefault();\n${TABLE_CHECK}`,
      ),
      /onTableKeyDown's Alt swallow does not return/,
    ],
    [
      "the roadmap gate restored",
      mutate(
        panel,
        TABLE_CHECK,
        TABLE_CHECK.replace("shift === undefined", "roadmapView === null"),
      ),
      /onTableKeyDown's nav return is not exactly/,
    ],
    [
      "shift declared off a roadmap too",
      mutate(panel, " || roadmapView === null ?", " ?"),
      /onTableKeyDown does not declare shift exactly once/,
    ],
    [
      "a second, shadowing shift inside the Alt block",
      mutate(
        panel,
        TABLE_CHECK,
        `      const shift = undefined;\n${TABLE_CHECK}`,
      ),
      /onTableKeyDown declares shift 2 times, not once/,
    ],
    [
      "the board card's check dropped",
      mutate(panel, CARD_CHECK, ""),
      /onBoardKeyDown does not return on isNavChord/,
    ],
    [
      "the board card's check negated",
      mutate(
        panel,
        CARD_CHECK,
        CARD_CHECK.replace("isNavChord", "!isNavChord"),
      ),
      /onBoardKeyDown does not return on isNavChord/,
    ],
  ]);
});

test("each App wiring loss fails the pin", () => {
  const SUB = 'import "@/lib/repo-tabs/subscribe";\n';
  const DECL = "  const tabsLoaded = useRepoTabsLoaded();\n";
  const STRIP = "        <RepoTabStrip />\n";
  const WELCOME = '        {view === "welcome" && <WelcomeScreen />}\n';
  const ACTIONS = "      <RepoTabActions />\n";
  const WATCHERS = "      <HiddenTabWatchers />\n";
  expectRed(appProblems, [
    [
      "the subscriber import removed",
      mutate(app, SUB, ""),
      /imports the last-checkout and tab subscribers 1 and 0 times/,
    ],
    [
      "the subscriber import moved down",
      mutate(
        mutate(app, SUB, ""),
        'import { MCP_WRITABLE_STORES } from "@/lib/mcp-writable-stores";\n',
        `import { MCP_WRITABLE_STORES } from "@/lib/mcp-writable-stores";\n${SUB}`,
      ),
      /not the import directly after the last-checkout one/,
    ],
    [
      "the gate without !tabsLoaded",
      mutate(
        app,
        "if (gitInstalled.isPending || !tabsLoaded) {",
        "if (gitInstalled.isPending) {",
      ),
      /the startup gate has no `!tabsLoaded` term/,
    ],
    [
      "the gate's term under &&",
      mutate(
        app,
        "if (gitInstalled.isPending || !tabsLoaded) {",
        "if (gitInstalled.isPending && !tabsLoaded) {",
      ),
      /the startup gate has no `!tabsLoaded` term/,
    ],
    [
      "tabsLoaded read from elsewhere",
      mutate(app, DECL, "  const tabsLoaded = true;\n"),
      /tabsLoaded is not read once from useRepoTabsLoaded/,
    ],
    [
      "tabsLoaded read after the gate",
      mutate(
        mutate(app, DECL, ""),
        "  if (gitInstalled.isError) {",
        `${DECL}  if (gitInstalled.isError) {`,
      ),
      /useRepoTabsLoaded\(\) comes after the startup gate/,
    ],
    [
      "the strip removed",
      mutate(app, STRIP, ""),
      /<RepoTabStrip \/> is not the root column's first child/,
    ],
    [
      "the strip after the welcome line",
      mutate(app, `${STRIP}${WELCOME}`, `${WELCOME}${STRIP}`),
      /<RepoTabStrip \/> is not the root column's first child/,
    ],
    [
      "the strip followed by another child",
      mutate(app, STRIP, `${STRIP}        <ActivityStrip />\n`),
      /does not follow <RepoTabStrip \/>/,
    ],
    [
      "the actions removed",
      mutate(app, ACTIONS, ""),
      /<RepoTabActions \/> is mounted 0 times/,
    ],
    [
      "the actions mounted twice",
      mutate(app, ACTIONS, `${ACTIONS}${ACTIONS}`),
      /<RepoTabActions \/> is mounted 2 times/,
    ],
    [
      "the actions inside a condition",
      mutate(app, ACTIONS, "      {false && <RepoTabActions />}\n"),
      /<RepoTabActions \/> is not a plain child of App's returned tree/,
    ],
    [
      "the actions inside a parenthesized condition",
      mutate(
        app,
        ACTIONS,
        "      {false && (\n        <RepoTabActions />\n      )}\n",
      ),
      /<RepoTabActions \/> is not a plain child of App's returned tree/,
    ],
    [
      "the watchers removed",
      mutate(app, WATCHERS, ""),
      /<HiddenTabWatchers \/> is mounted 0 times/,
    ],
    [
      "the watchers mounted twice",
      mutate(app, WATCHERS, `${WATCHERS}${WATCHERS}`),
      /<HiddenTabWatchers \/> is mounted 2 times/,
    ],
    [
      "the watchers inside a condition",
      mutate(app, WATCHERS, "      {false && <HiddenTabWatchers />}\n"),
      /<HiddenTabWatchers \/> is not a plain child of App's returned tree/,
    ],
    [
      "the watchers inside a parenthesized condition",
      mutate(
        app,
        WATCHERS,
        "      {false && (\n        <HiddenTabWatchers />\n      )}\n",
      ),
      /<HiddenTabWatchers \/> is not a plain child of App's returned tree/,
    ],
  ]);
});

test("an unreadable or empty source fails closed", () => {
  assert.ok(panelProblems("const x = `").length > 0);
  assert.ok(appProblems("export const x = 1;\n").length > 0);
  assert.ok(panelProblems("export const x = 1;\n").length > 0);
});
