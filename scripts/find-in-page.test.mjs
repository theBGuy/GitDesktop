// Pins find in page (src/features/find/). Group 1: the pure engine in
// find-text.ts, its matching rules under Match case and Match whole word, the
// whitespace rule (folded per block, never inside `<pre>`), and the index and
// scroll helpers; each option rule runs beside the other value of the option
// as its control, and the query's whitespace fold has an in-memory mutation
// control (the module re-loaded with that fold removed). Group 3: the names
// shared across files: the two highlight names in highlight-registry.ts and
// their `::highlight()` rules in App.css, and FIND_PROSE_SELECTOR in
// find-dom.ts against the class markdown.tsx puts on its body root.
//
// find-text.ts is imported straight from `src/` under Node's type stripping
// (the guards job runs this file with no node_modules), so it stays free of
// runtime imports. Every other source here is read as TEXT, never imported.
// An unreadable or empty source fails, never skips.
//
// Not testable here: text collection and ranges over a real DOM (find-dom.ts),
// painting, and the reveal's scrolling. Those need jsdom or the live app.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as engine from "../src/features/find/find-text.ts";
import {
  maskNonCode,
  matchBrace,
  readable,
  srcEntries,
} from "./lib/ts-mask.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** A source file's text; fails on a missing or empty file. */
function readSource(rel) {
  const text = readFileSync(join(REPO_ROOT, rel), "utf8");
  assert.ok(text.trim().length > 0, `${rel}: empty`);
  return text;
}

const ENGINE_FILE = "src/features/find/find-text.ts";

/** find-text.ts with `mutate` applied to its source, type-stripped and loaded
 *  as a data: module. */
async function mutatedEngine(mutate) {
  const source = mutate(readSource(ENGINE_FILE));
  const js = stripTypeScriptTypes(source);
  return import(`data:text/javascript,${encodeURIComponent(js)}`);
}

/** Replaces exactly one occurrence of `from`; fails when there is none or
 *  more, so a control never runs against an unmutated engine. */
function replaceOnce(source, from, to) {
  const parts = source.split(from);
  assert.equal(parts.length, 2, `expected one "${from}" in the source`);
  return parts.join(to);
}

// ---------------------------------------------------------------- group 1

const NBSP = String.fromCharCode(160);
const OFF = { matchCase: false, wholeWord: false };
const CASE = { matchCase: true, wholeWord: false };
const WORD = { matchCase: false, wholeWord: true };
const BOTH = { matchCase: true, wholeWord: true };
const CASE_MODES = [OFF, CASE];

/** One block: its first part starts it. */
function block(...parts) {
  return parts.map((text, i) => ({ text, pre: false, breakBefore: i === 0 }));
}

/** One `<pre>` block. */
function preBlock(...parts) {
  return parts.map((text, i) => ({ text, pre: true, breakBefore: i === 0 }));
}

function doc(...blocks) {
  return blocks.flat();
}

/** The original text each match covers, read back through its span. */
function matched(pieces, spans) {
  return spans.map(({ start, end }) => {
    let out = "";
    for (let p = start.piece; p <= end.piece; p++) {
      const text = pieces[p].text;
      const from = p === start.piece ? start.offset : 0;
      const to = p === end.piece ? end.offset : text.length;
      out += text.slice(from, to);
    }
    return out;
  });
}

function find(pieces, query, options, impl = engine) {
  return matched(pieces, impl.findMatches(pieces, query, options));
}

test("a match inside one text node maps back to its offsets", () => {
  const pieces = doc(block("say hello there"));
  const spans = engine.findMatches(pieces, "hello", OFF);
  assert.deepEqual(spans, [
    { start: { piece: 0, offset: 4 }, end: { piece: 0, offset: 9 } },
  ]);
});

test("a match spans inline elements of one block", () => {
  const pieces = doc(block("see the ", "bold", " move and a ", "link"));
  assert.deepEqual(find(pieces, "the bold move", OFF), ["the bold move"]);
  assert.deepEqual(find(pieces, "a link", OFF), ["a link"]);
});

test("a match spans highlighted code tokens inside a <pre>", () => {
  const pieces = doc(preBlock("const", " ", "x", " = ", "1;"));
  assert.deepEqual(find(pieces, "const x = 1", OFF), ["const x = 1"]);
});

test("a match never crosses a block", () => {
  const pieces = doc(block("first foo"), block("bar second"));
  assert.deepEqual(find(pieces, "foo bar", OFF), []);
  assert.deepEqual(find(pieces, "foobar", OFF), []);
  const items = doc(block("item foo"), block("bar item"));
  assert.deepEqual(find(items, "foo", OFF), ["foo"]);
});

test("matches are non-overlapping and literal", () => {
  assert.deepEqual(find(doc(block("aaa")), "aa", OFF), ["aa"]);
  assert.deepEqual(find(doc(block("aaaa")), "aa", OFF), ["aa", "aa"]);
  const meta = doc(block("a .* b $& c [ d"));
  assert.deepEqual(find(meta, ".*", OFF), [".*"]);
  assert.deepEqual(find(meta, "$&", OFF), ["$&"]);
  assert.deepEqual(find(meta, "[", OFF), ["["]);
  assert.deepEqual(find(doc(block("ab")), "abc", OFF), []);
});

test("case folding keeps every offset: U+0130 and U+00DF before a match", () => {
  const dotted = String.fromCharCode(0x130);
  const sharp = String.fromCharCode(0xdf);
  const pieces = doc(block(`${dotted}${sharp}x Target y`));
  const spans = engine.findMatches(pieces, "target", OFF);
  assert.deepEqual(matched(pieces, spans), ["Target"]);
  assert.equal(spans[0].start.offset, 4);
  // Each keeps its own spelling: a fold that changes length is skipped.
  assert.deepEqual(find(pieces, `${dotted}${sharp}`, OFF), [
    `${dotted}${sharp}`,
  ]);
});

test("an empty or whitespace-only query matches nothing", () => {
  const pieces = doc(block("a b"), preBlock("  "));
  for (const options of [OFF, CASE, WORD, BOTH]) {
    assert.deepEqual(engine.findMatches(pieces, "", options), []);
    assert.deepEqual(engine.findMatches(pieces, " ", options), []);
    assert.deepEqual(engine.findMatches(pieces, `\n${NBSP}`, options), []);
  }
});

test("a leading or trailing space in the query is kept", () => {
  const pieces = doc(block("foo. foo bar"));
  assert.deepEqual(find(pieces, "foo ", OFF), ["foo "]);
  assert.deepEqual(find(pieces, " bar", OFF), [" bar"]);
  assert.deepEqual(find(doc(block("foo.")), "foo ", OFF), []);
});

// Match case: the same fixture and query, the option off then on.
test("Match case: `Foo foo` / `foo` is 2 off and 1 on", () => {
  const pieces = doc(block("Foo foo"));
  assert.equal(engine.findMatches(pieces, "foo", OFF).length, 2);
  assert.deepEqual(find(pieces, "foo", CASE), ["foo"]);
  assert.deepEqual(find(pieces, "FOO", OFF), ["Foo", "foo"]);
  assert.deepEqual(find(pieces, "FOO", CASE), []);
});

// Match whole word: the same fixture and query, the option off then on.
test("Match whole word: `foo food foo_bar foo.` / `foo` is 4 off and 2 on", () => {
  const pieces = doc(block("foo food foo_bar foo."));
  assert.equal(engine.findMatches(pieces, "foo", OFF).length, 4);
  const spans = engine.findMatches(pieces, "foo", WORD);
  assert.equal(spans.length, 2);
  assert.deepEqual(
    spans.map((s) => s.start.offset),
    [0, 17],
  );
});

test("all four option combinations on one fixture", () => {
  const pieces = doc(block("Foo foo food FOO."));
  const count = (o) => engine.findMatches(pieces, "foo", o).length;
  assert.equal(count(OFF), 4);
  assert.equal(count(CASE), 2);
  assert.equal(count(WORD), 3);
  assert.equal(count(BOTH), 1);
});

// Non-ASCII fixtures are built from code points, never typed.
const cps = (...c) => String.fromCodePoint(...c);
const E_ACUTE = cps(0xe9);
const COMBINING_ACUTE = cps(0x301);
const PRIVET = cps(0x43f, 0x440, 0x438, 0x432, 0x435, 0x442);
const MIR = cps(0x43c, 0x438, 0x440);
const CYR_TAIL = cps(0x441, 0x442, 0x432, 0x438, 0x435);
const TOKYO = cps(0x6771, 0x4eac);
const CJK_TAIL = cps(0x90fd, 0x5e81);

const WHOLE_WORD_CASES = [
  // [text, query, matches with whole word on]
  ["foo.", "foo", 1],
  ["(foo)", "foo", 1],
  ["foo-bar", "foo", 1],
  ["foo bar", "foo", 1],
  ["food", "foo", 0],
  ["foo2", "foo", 0],
  ["foo_bar", "foo", 0],
  ["xfoo", "foo", 0],
  ["v0.17.0", "17", 1],
  ["v0.17.0", "0.17", 0],
  ["see #123.", "#123", 1],
  ["#1234", "#123", 0],
  ["xfoo.bar", "foo.", 0],
  ["a foo.bar", "foo.", 1],
  [`caf${E_ACUTE}`, "caf", 0],
  [`cafe${COMBINING_ACUTE}`, "cafe", 0],
  [`${PRIVET} ${MIR}`, PRIVET, 1],
  [`${PRIVET}${CYR_TAIL}`, PRIVET, 0],
  [`${TOKYO}${CJK_TAIL}`, TOKYO, 0],
];

for (const [text, query, expected] of WHOLE_WORD_CASES) {
  test(`whole word: ${JSON.stringify(query)} in ${JSON.stringify(text)} = ${expected}`, () => {
    const pieces = doc(block(text));
    assert.equal(engine.findMatches(pieces, query, WORD).length, expected);
    // Control: with the option off every case finds its substring.
    assert.equal(engine.findMatches(pieces, query, OFF).length, 1);
  });
}

test("whole word: an astral letter beside the match is a word character", () => {
  const astralLetter = String.fromCodePoint(0x1d400);
  const astralSymbol = String.fromCodePoint(0x1f600);
  assert.equal(
    engine.findMatches(doc(block(`${astralLetter}foo`)), "foo", WORD).length,
    0,
  );
  assert.equal(
    engine.findMatches(doc(block(`foo${astralLetter}`)), "foo", WORD).length,
    0,
  );
  assert.equal(
    engine.findMatches(
      doc(block(`${astralSymbol}foo${astralSymbol}`)),
      "foo",
      WORD,
    ).length,
    1,
  );
});

test("whole word: a block edge is a boundary, an inline edge is not", () => {
  const blocks = doc(block("barfoo"), block("foo"), block("foobar"));
  assert.deepEqual(find(blocks, "foo", WORD), ["foo"]);
  const edges = doc(block("foo first"), block("last foo"));
  assert.equal(engine.findMatches(edges, "foo", WORD).length, 2);
  const inline = doc(block("foo", "bar"));
  assert.equal(engine.findMatches(inline, "foo", WORD).length, 0);
  assert.equal(engine.findMatches(inline, "foo", OFF).length, 1);
  const split = doc(block("a fo", "o b"));
  assert.deepEqual(find(split, "foo", WORD), ["foo"]);
});

test("whole word: a rejected candidate advances one code point", () => {
  assert.deepEqual(
    engine
      .findMatches(doc(block("xfoo foo")), "foo", WORD)
      .map((s) => s.start.offset),
    [5],
  );
});

// The whitespace rule, each case with Match case off and on.
const WHITESPACE_CASES = [
  ["two-space query, one-gap text", "foo bar", "foo  bar", 1],
  ["one-space query, soft line break", "foo\nbar", "foo bar", 1],
  ["one-space query, no-break space", `foo${NBSP}bar`, "foo bar", 1],
  ["no-break space query, plain space", "foo bar", `foo${NBSP}bar`, 1],
  ["line-break query, plain space", "foo bar", "foo\nbar", 1],
];

for (const [name, text, query, expected] of WHITESPACE_CASES) {
  for (const options of CASE_MODES) {
    test(`whitespace: ${name} (matchCase ${options.matchCase})`, () => {
      const spans = engine.findMatches(doc(block(text)), query, options);
      assert.equal(spans.length, expected);
    });
  }
}

test("whitespace: a folded run covers the whole run it came from", () => {
  const pieces = doc(block("foo  ", "\n bar"));
  for (const options of CASE_MODES)
    assert.deepEqual(find(pieces, "foo bar", options), ["foo  \n bar"]);
});

test("whitespace: inside <pre> neither side folds", () => {
  const pieces = doc(preBlock("a  b"));
  for (const options of CASE_MODES) {
    assert.equal(engine.findMatches(pieces, "a b", options).length, 0);
    assert.deepEqual(find(pieces, "a  b", options), ["a  b"]);
    assert.equal(
      engine.findMatches(doc(preBlock("a\nb")), "a b", options).length,
      0,
    );
  }
});

test("control: folding only the text breaks the query cases", async () => {
  const textOnly = await mutatedEngine((source) =>
    replaceOnce(source, 'query.replace(WHITESPACE_RUNS, " ")', "query"),
  );
  for (const options of CASE_MODES) {
    assert.equal(
      textOnly.findMatches(doc(block("foo  bar")), "foo  bar", options).length,
      0,
      "two-space query",
    );
    assert.equal(
      textOnly.findMatches(doc(block("foo bar")), `foo${NBSP}bar`, options)
        .length,
      0,
      "no-break space query",
    );
  }
});

test("control: an engine ignoring Match case reds the case pins", async () => {
  const caseless = await mutatedEngine((source) =>
    replaceOnce(source, "options.matchCase ? q : fold(q)", "fold(q)"),
  );
  // The text side still compares exactly, so the folded query misses `Foo`.
  assert.notEqual(
    caseless.findMatches(doc(block("Foo foo")), "FOO", CASE).length,
    engine.findMatches(doc(block("Foo foo")), "FOO", CASE).length,
  );
});

test("isWordChar: letters, marks and numbers of any script, and _", () => {
  for (const cp of [
    "a",
    "Z",
    E_ACUTE,
    cps(0x436),
    TOKYO[0],
    "5",
    cps(0x663),
    "_",
    COMBINING_ACUTE,
  ])
    assert.equal(engine.isWordChar(cp), true, cp);
  for (const cp of [
    " ",
    ".",
    "-",
    "#",
    "(",
    "$",
    String.fromCodePoint(0x1f600),
  ])
    assert.equal(engine.isWordChar(cp), false, cp);
  assert.equal(engine.isWordChar(String.fromCodePoint(0x1d400)), true);
});

test("stepIndex wraps at both ends", () => {
  assert.equal(engine.stepIndex(0, 3, -1), 2);
  assert.equal(engine.stepIndex(2, 3, 1), 0);
  assert.equal(engine.stepIndex(1, 3, 1), 2);
  assert.equal(engine.stepIndex(-1, 3, 1), 0);
  assert.equal(engine.stepIndex(-1, 3, -1), 2);
  assert.equal(engine.stepIndex(0, 1, 1), 0);
  assert.equal(engine.stepIndex(0, 0, 1), -1);
});

test("carryIndex clamps into the new count", () => {
  assert.equal(engine.carryIndex(5, 3), 2);
  assert.equal(engine.carryIndex(1, 3), 1);
  assert.equal(engine.carryIndex(-1, 3), 0);
  assert.equal(engine.carryIndex(2, 0), -1);
});

test("countLabel reads the 0-based index as an ordinal", () => {
  assert.equal(engine.countLabel(1, 13), "2 of 13");
  assert.equal(engine.countLabel(0, 1), "1 of 1");
});

test("revealDelta: zero inside, minimal outside, start first when too tall", () => {
  assert.equal(engine.revealDelta(10, 20, 0, 100, 8), 0);
  assert.equal(engine.revealDelta(0, 100, 0, 100, 8), 0);
  assert.equal(engine.revealDelta(150, 160, 0, 100, 8), 68);
  assert.equal(engine.revealDelta(-40, -30, 0, 100, 8), -48);
  assert.equal(engine.revealDelta(90, 110, 0, 100, 8), 18);
  assert.equal(engine.revealDelta(150, 400, 0, 100, 8), 142);
});

// ---------------------------------------------------------------- group 3

const REGISTRY_FILE = "src/features/find/highlight-registry.ts";
const DOM_FILE = "src/features/find/find-dom.ts";
const CSS_FILE = "src/App.css";
const MARKDOWN_FILE = "src/components/markdown/markdown.tsx";

/** The string value of `export const <name> = "...";`, exactly once. */
function exportedString(source, file, name) {
  const re = new RegExp(`export const ${name} = "([^"\\n]+)";`, "g");
  const hits = [...source.matchAll(re)];
  assert.equal(hits.length, 1, `${file}: expected one \`${name}\``);
  return hits[0][1];
}

/** Each highlight name is ruled once in the CSS, comments ignored. */
function pinHighlightRules(registry, css) {
  const plainCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const name of ["FIND_HIGHLIGHT", "FIND_HIGHLIGHT_CURRENT"]) {
    const value = exportedString(registry, REGISTRY_FILE, name);
    const rules = plainCss.split(`::highlight(${value})`).length - 1;
    assert.equal(rules, 1, `${CSS_FILE}: expected one ::highlight(${value})`);
  }
}

/** The selector is one class, and markdown.tsx carries it as a class token
 *  inside a string literal. */
function pinProseSelector(dom, markdown) {
  const selector = exportedString(dom, DOM_FILE, "FIND_PROSE_SELECTOR");
  const m = /^\.([A-Za-z][\w-]*)$/.exec(selector);
  assert.ok(m, `${DOM_FILE}: FIND_PROSE_SELECTOR must be one class`);
  const token = new RegExp(`"(?:[^"\\n]*\\s)?${m[1]}(?:\\s[^"\\n]*)?"`);
  assert.match(
    markdown,
    token,
    `${MARKDOWN_FILE}: no class string carries ${m[1]}`,
  );
}

test("the highlight names match their App.css rules", () => {
  pinHighlightRules(readSource(REGISTRY_FILE), readSource(CSS_FILE));
});

test("control: a renamed or commented-out rule fails the pin", () => {
  const registry = readSource(REGISTRY_FILE);
  const css = readSource(CSS_FILE);
  assert.throws(() =>
    pinHighlightRules(
      registry,
      replaceOnce(css, "::highlight(gd-find-current)", "::highlight(gd-other)"),
    ),
  );
  assert.throws(() =>
    pinHighlightRules(
      registry,
      replaceOnce(
        css,
        "::highlight(gd-find) {",
        "/* ::highlight(gd-find) */ .x {",
      ),
    ),
  );
  assert.throws(() =>
    pinHighlightRules(replaceOnce(registry, '"gd-find"', '"gd-found"'), css),
  );
});

test("FIND_PROSE_SELECTOR matches the class markdown.tsx puts on its body", () => {
  pinProseSelector(readSource(DOM_FILE), readSource(MARKDOWN_FILE));
});

test("control: a renamed body class or selector fails the pin", () => {
  const dom = readSource(DOM_FILE);
  const markdown = readSource(MARKDOWN_FILE);
  assert.throws(() =>
    pinProseSelector(
      dom,
      markdown.replaceAll("markdown-body", "markdown-root"),
    ),
  );
  assert.throws(() =>
    pinProseSelector(
      replaceOnce(dom, '".markdown-body"', '".markdown-bodies"'),
      markdown,
    ),
  );
});

test("an unreadable or empty source fails", () => {
  assert.throws(() => readSource("src/features/find/missing-file.ts"));
  assert.throws(() => exportedString("", "empty", "FIND_HIGHLIGHT"));
});

// ---------------------------------------------------------------- group 4
// The Windows find-key guard in useHotkeysListener: it only prevents the
// default, never stops propagation or returns, and its key set is exactly the
// webview's five find chords. The twin of scripts/hotkeys-f7-guard.test.mjs.

const HOTKEYS_FILE = "src/lib/hotkeys/hotkeys.tsx";
const FIND_KEYS = ["mod+f", "f3", "shift+f3", "mod+g", "mod+shift+g"];

/** The one `if` whose condition reads NATIVE_FIND_KEYS, masked. */
function findKeyGuard(source) {
  const masked = maskNonCode(source, true);
  const blocks = [];
  for (const m of masked.matchAll(/\bif\s*\(/g)) {
    const parenOpen = m.index + m[0].length - 1;
    const parenClose = matchBrace(masked, parenOpen);
    assert.ok(parenClose > parenOpen, `${HOTKEYS_FILE}: unbalanced if`);
    const condition = masked.slice(parenOpen + 1, parenClose);
    if (!/\bNATIVE_FIND_KEYS\b/.test(condition)) continue;
    const open =
      parenClose + 1 + /^\s*/.exec(masked.slice(parenClose + 1))[0].length;
    assert.equal(masked[open], "{", `${HOTKEYS_FILE}: the guard needs a block`);
    const close = matchBrace(masked, open);
    blocks.push({ condition, block: masked.slice(open + 1, close) });
  }
  assert.equal(
    blocks.length,
    1,
    `${HOTKEYS_FILE}: expected one find-key guard`,
  );
  return blocks[0];
}

function pinFindKeyGuard(source) {
  const { condition, block } = findKeyGuard(source);
  assert.match(condition, /\bisWindows\b/, "the guard is Windows only");
  assert.match(block, /\be\.preventDefault\(\)/, "the guard prevents");
  assert.doesNotMatch(
    `${condition}\n${block}`,
    /\b(?:stopPropagation|stopImmediatePropagation|cancelBubble|return)\b/,
    "the find-key guard must never stop propagation or return",
  );
  const set = /const NATIVE_FIND_KEYS\b[^=]*=\s*new Set\(\[([^\]]*)\]\)/.exec(
    source,
  );
  assert.ok(set, `${HOTKEYS_FILE}: NATIVE_FIND_KEYS must be a Set literal`);
  const keys = [...set[1].matchAll(/"([^"]+)"/g)].map((k) => k[1]).sort();
  assert.deepEqual(keys, [...FIND_KEYS].sort());
}

test("the find-key guard only prevents, over exactly the five find chords", () => {
  pinFindKeyGuard(readSource(HOTKEYS_FILE));
});

test("control: a stop spelling, an early return or a changed key set fails", () => {
  const source = readSource(HOTKEYS_FILE);
  const prevent = 'NATIVE_FIND_KEYS.has(eventToBinding(e) ?? "")) {';
  for (const insert of [
    "e.stopPropagation();",
    "e.cancelBubble = true;",
    "return;",
  ])
    assert.throws(() =>
      pinFindKeyGuard(replaceOnce(source, prevent, `${prevent}\n${insert}`)),
    );
  assert.throws(() =>
    pinFindKeyGuard(replaceOnce(source, '"mod+shift+g",', '"mod+shift+h",')),
  );
  assert.throws(() =>
    pinFindKeyGuard(replaceOnce(source, "isWindows && NATIVE", "NATIVE")),
  );
});

// ---------------------------------------------------------------- group 2
// The adopter roster: each reading-pane host calls useFindScope once into a
// binding and reads all four of its members (pane root, search root, the pane
// keydown and the bar), each list filter input passes useFindFromFilter's
// handler as its onKeyDown, and no file outside src/features/find/ and
// src/test/ calls either hook. Sources are read as masked TEXT (comments and
// strings blanked), so a mention in a comment neither counts nor hides a call.

const PANE_HOSTS = [
  "src/features/tags/TagDetailView.tsx",
  "src/features/pulls/RemotePrView.tsx",
  "src/features/issues/RemoteIssueView.tsx",
  "src/features/discussions/DiscussionView.tsx",
  "src/features/help/HelpScreen.tsx",
  "src/features/pulls/LocalPrView.tsx",
  "src/features/issues/LocalIssueView.tsx",
  "src/features/issues/JiraIssueView.tsx",
];
const FILTER_INPUTS = [
  "src/features/conversations/ConversationListPanel.tsx",
  "src/features/tags/TagsPanel.tsx",
  "src/features/discussions/DiscussionsPanel.tsx",
];
const SCOPE_MEMBERS = ["paneRef", "rootRef", "onPaneKeyDown", "bar"];

const maskedSource = (text) => maskNonCode(text.replace(/\r\n/g, "\n"), true);

function pinPaneHost(text, file) {
  const code = maskedSource(text);
  const calls = code.match(/\buseFindScope\(/g) ?? [];
  assert.equal(calls.length, 1, `${file}: calls useFindScope( exactly once`);
  const bound = /\bconst\s+(\w+)\s*=\s*useFindScope\(/.exec(code);
  assert.ok(bound, `${file}: binds useFindScope's result`);
  for (const member of SCOPE_MEMBERS)
    assert.match(
      code,
      new RegExp(`\\b${bound[1]}\\.${member}\\b`),
      `${file}: reads .${member}`,
    );
}

function pinFilterInput(text, file) {
  const code = maskedSource(text);
  const bound = /\bconst\s+(\w+)\s*=\s*useFindFromFilter\(\s*\)/.exec(code);
  assert.ok(bound, `${file}: binds useFindFromFilter()`);
  assert.match(
    code,
    new RegExp(`\\bonKeyDown=\\{${bound[1]}\\}`),
    `${file}: passes the handler as the input's onKeyDown`,
  );
}

/** Files outside the find module and the tests that call either hook. */
function hookCallers() {
  const found = [];
  let scanned = 0;
  for (const [rel, text] of srcEntries(
    REPO_ROOT,
    (rel) =>
      !rel.startsWith("src/features/find/") && !rel.startsWith("src/test/"),
  )) {
    scanned++;
    const code = maskNonCode(readable(rel, text), rel.endsWith(".tsx"));
    if (/\buseFind(?:Scope|FromFilter)\(/.test(code)) found.push(rel);
  }
  assert.ok(scanned > 100, `scanned only ${scanned} files under src/`);
  return found.sort();
}

test("each reading-pane host wires all four scope members", () => {
  for (const file of PANE_HOSTS) pinPaneHost(readSource(file), file);
});

test("each list filter input passes the find handler as its onKeyDown", () => {
  for (const file of FILTER_INPUTS) pinFilterInput(readSource(file), file);
});

test("no file outside the roster calls either hook", () => {
  assert.deepEqual(hookCallers(), [...PANE_HOSTS, ...FILTER_INPUTS].sort());
});

test("control: a host missing a member or the call, or an unwired input, fails", () => {
  const host = readSource(PANE_HOSTS[0]);
  for (const member of SCOPE_MEMBERS)
    assert.throws(() =>
      pinPaneHost(host.replaceAll(`find.${member}`, "find.other"), "control"),
    );
  assert.throws(() =>
    pinPaneHost(host.replace("useFindScope(", "useOtherScope("), "control"),
  );
  assert.throws(() =>
    pinPaneHost(
      host.replace("= useFindScope(", "= useOtherScope(\n// useFindScope("),
      "control",
    ),
  );
  const input = readSource(FILTER_INPUTS[0]);
  assert.throws(() =>
    pinFilterInput(
      replaceOnce(input, "onKeyDown={findFromFilter}", ""),
      "control",
    ),
  );
  assert.throws(() => pinFilterInput("", "control"));
});
