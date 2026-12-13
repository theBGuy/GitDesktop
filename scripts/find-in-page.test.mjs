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
  tagEnd,
} from "./lib/ts-mask.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** A source file's text; fails on a missing or empty file. */
function readSource(rel) {
  const text = readFileSync(join(REPO_ROOT, rel), "utf8");
  assert.ok(text.trim().length > 0, `${rel}: empty`);
  return text;
}

const ENGINE_FILE = "src/features/find/find-text.ts";

/** Line endings folded to LF, so a mutation anchor written with `\n` matches
 *  a CRLF checkout too. */
const lf = (text) => text.replace(/\r\n/g, "\n");

/** find-text.ts with `mutate` applied to its LF-folded source, type-stripped
 *  and loaded as a data: module. */
async function mutatedEngine(mutate) {
  const source = mutate(lf(readSource(ENGINE_FILE)));
  const js = stripTypeScriptTypes(source);
  return import(`data:text/javascript,${encodeURIComponent(js)}`);
}

/** Replaces exactly one occurrence of `from` in the LF-folded source; fails
 *  when there is none or more, so a control never runs unmutated. */
function replaceOnce(source, from, to) {
  const parts = lf(source).split(lf(from));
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
  // The valid match overlaps the rejected `xa-a` candidate's own text: an
  // engine skipping the whole candidate never sees it.
  assert.deepEqual(
    engine
      .findMatches(doc(block("xa-a-a")), "a-a", WORD)
      .map((s) => s.start.offset),
    [3],
  );
});

test("control: skipping a whole rejected candidate misses the overlap", async () => {
  const skipping = await mutatedEngine((source) =>
    replaceOnce(
      source,
      "from = at + firstCodePoint(hay.slice(at, at + 2)).length;",
      "from = end;",
    ),
  );
  assert.equal(
    skipping.findMatches(doc(block("xa-a-a")), "a-a", WORD).length,
    0,
  );
});

// Greek sigma: per-code-point lower-casing keeps final sigma apart.
const CAP_SIGMA = cps(0x3a3);
const FINAL = cps(0x3c2);
const SMALL_SIGMA = cps(0x3c3);
const LOGO = cps(0x3bb, 0x3bf, 0x3b3, 0x3bf);
const CAP_LOGO = cps(0x39b, 0x39f, 0x393, 0x39f);

test("case folding: final sigma matches capital and small sigma", () => {
  for (const [text, query] of [
    [`${CAP_LOGO}${CAP_SIGMA}`, `${LOGO}${FINAL}`],
    [`${LOGO}${FINAL}`, `${CAP_LOGO}${CAP_SIGMA}`],
    [`${LOGO}${SMALL_SIGMA}`, `${LOGO}${FINAL}`],
  ])
    assert.equal(
      engine.findMatches(doc(block(text)), query, OFF).length,
      1,
      `${text} / ${query}`,
    );
  assert.equal(
    engine.findMatches(
      doc(block(`${LOGO}${SMALL_SIGMA}`)),
      `${LOGO}${FINAL}`,
      CASE,
    ).length,
    0,
  );
  assert.equal(
    engine.findMatches(doc(block(`${LOGO}${FINAL}`)), `${LOGO}${FINAL}`, CASE)
      .length,
    1,
  );
});

test("control: an engine without the sigma fold misses final sigma", async () => {
  const plain = await mutatedEngine((source) =>
    replaceOnce(
      source,
      "if (lower === FINAL_SIGMA) out += SIGMA;\n    else ",
      "",
    ),
  );
  assert.equal(
    plain.findMatches(
      doc(block(`${CAP_LOGO}${CAP_SIGMA}`)),
      `${LOGO}${FINAL}`,
      OFF,
    ).length,
    0,
  );
});

// Simple case folds toLowerCase misses: the micro sign and Greek mu, long s
// and s.
test("case folding: micro sign matches mu and long s matches s, Match case off only", () => {
  for (const [text, query] of [
    [cps(0x31, 0x30, 0xb5, 0x6d), cps(0x31, 0x30, 0x3bc, 0x6d)],
    [cps(0x31, 0x30, 0x3bc, 0x6d), cps(0x31, 0x30, 0xb5, 0x6d)],
    [cps(0x31, 0x30, 0xb5, 0x6d), cps(0x31, 0x30, 0x39c, 0x6d)],
    [cps(0x6c, 0x61, 0x17f, 0x74), "last"],
    ["LAST", cps(0x6c, 0x61, 0x17f, 0x74)],
  ]) {
    assert.equal(engine.findMatches(doc(block(text)), query, OFF).length, 1);
    assert.equal(engine.findMatches(doc(block(text)), query, CASE).length, 0);
  }
});

test("case folding: every simple-fold row keeps its length and offsets", () => {
  assert.equal(engine.SIMPLE_FOLDS.size, 24);
  for (const [from, to] of engine.SIMPLE_FOLDS) {
    const name = from.codePointAt(0).toString(16);
    assert.equal(from.length, 1, name);
    assert.equal(to.length, 1, name);
    assert.ok(new RegExp(to, "iu").test(from), name);
    const spans = engine.findMatches(doc(block(`a${from}b`)), `a${to}b`, OFF);
    assert.deepEqual(
      spans,
      [{ start: { piece: 0, offset: 0 }, end: { piece: 0, offset: 3 } }],
      name,
    );
    const inner = engine.findMatches(doc(block(`x${from}y`)), to, OFF);
    assert.deepEqual(
      inner,
      [{ start: { piece: 0, offset: 1 }, end: { piece: 0, offset: 2 } }],
      name,
    );
  }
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

// [start, end, viewStart, viewEnd, margin] -> delta, then the shown span.
const REVEAL_EDGES = [
  // Fits, but not with the whole margin: the margin shrinks, never the match.
  ["end clipped, room for 10 a side", [30, 110, 0, 100, 24], 20],
  ["start clipped, room for 10 a side", [-50, 30, 0, 100, 24], -60],
  ["exactly the view's height, below", [20, 120, 0, 100, 24], 20],
  ["exactly the view's height, above", [-20, 80, 0, 100, 24], -20],
  ["room for the whole margin", [150, 160, 0, 100, 24], 84],
  ["an offset view", [230, 310, 200, 300, 24], 20],
  // Taller than the view: its start lines up `margin` below the view's start.
  ["taller, below", [150, 400, 0, 100, 24], 126],
  ["taller, straddling", [-50, 150, 0, 100, 24], -74],
  // A view shorter than two margins: the start lands half the view below its
  // start, so it is never left outside.
  ["taller than a short view, below it", [24, 111, 0, 20, 24], 14],
  ["taller than a short view, above it", [-100, 50, 0, 20, 24], -110],
];

for (const [name, args, delta] of REVEAL_EDGES) {
  test(`revealDelta: ${name}`, () => {
    const [start, end, viewStart, viewEnd] = args;
    const got = engine.revealDelta(...args);
    assert.equal(got, delta);
    if (end - start <= viewEnd - viewStart) {
      assert.ok(start - got >= viewStart, "start shown");
      assert.ok(end - got <= viewEnd, "end shown");
    } else {
      assert.ok(start - got >= viewStart, "start shown");
      assert.ok(start - got < viewEnd, "start inside the view");
    }
  });
}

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
    const parts = plainCss.split(`::highlight(${value})`);
    assert.equal(
      parts.length - 1,
      1,
      `${CSS_FILE}: expected one ::highlight(${value})`,
    );
    // Every match carries a cue beyond colour: its rule draws an underline.
    const body = /^\s*\{([^}]*)\}/.exec(parts[1]);
    assert.ok(body, `${CSS_FILE}: ::highlight(${value}) needs a rule body`);
    assert.match(
      body[1],
      /(?:^|[;\s])text-decoration\s*:\s*underline\b/,
      `${CSS_FILE}: ::highlight(${value}) must underline`,
    );
  }
}

/** The selector is one class, and markdown.tsx carries it as a class token
 *  inside a string literal in code: a hit counts only from a code string's
 *  opening quote to its closing one. The mask keeps both quotes of every code
 *  string and blanks the rest, so its quotes pair up in order. */
function pinProseSelector(dom, markdown) {
  const selector = exportedString(dom, DOM_FILE, "FIND_PROSE_SELECTOR");
  const m = /^\.([A-Za-z][\w-]*)$/.exec(selector);
  assert.ok(m, `${DOM_FILE}: FIND_PROSE_SELECTOR must be one class`);
  const token = new RegExp(`"(?:[^"\\n]*\\s)?${m[1]}(?:\\s[^"\\n]*)?"`, "g");
  const text = lf(markdown);
  const quotes = [...maskNonCode(text, true).matchAll(/"/g)].map(
    (q) => q.index,
  );
  assert.equal(quotes.length % 2, 0, `${MARKDOWN_FILE}: unpaired quote`);
  const closeOf = new Map();
  for (let i = 0; i < quotes.length; i += 2)
    closeOf.set(quotes[i], quotes[i + 1]);
  assert.ok(
    [...text.matchAll(token)].some(
      (hit) => closeOf.get(hit.index) === hit.index + hit[0].length - 1,
    ),
    `${MARKDOWN_FILE}: no class string carries ${m[1]}`,
  );
}

test("the highlight names match their App.css rules", () => {
  pinHighlightRules(readSource(REGISTRY_FILE), readSource(CSS_FILE));
});

test("control: a highlight rule without its underline fails the pin", () => {
  const registry = readSource(REGISTRY_FILE);
  const css = readSource(CSS_FILE);
  for (const name of ["gd-find", "gd-find-current"]) {
    const header = `::highlight(${name}) {`;
    const at = css.indexOf(header);
    assert.ok(at >= 0, `${CSS_FILE}: no ${header}`);
    const close = css.indexOf("}", at);
    const rule = css.slice(at, close);
    assert.ok(rule.includes("text-decoration: underline;"), name);
    const stripped = rule.replace("text-decoration: underline;", "");
    assert.throws(
      () =>
        pinHighlightRules(
          registry,
          css.slice(0, at) + stripped + css.slice(close),
        ),
      name,
    );
  }
});

test("control: a renamed or commented-out rule fails the pin", () => {
  const registry = readSource(REGISTRY_FILE);
  const css = readSource(CSS_FILE);
  // Each mutation is made (and asserted) outside the throws, so a missing
  // anchor fails the control instead of passing it.
  const renamed = replaceOnce(
    css,
    "::highlight(gd-find-current)",
    "::highlight(gd-other)",
  );
  const commented = replaceOnce(
    css,
    "::highlight(gd-find) {",
    "/* ::highlight(gd-find) */ .x {",
  );
  const otherName = replaceOnce(registry, '"gd-find"', '"gd-found"');
  assert.throws(() => pinHighlightRules(registry, renamed));
  assert.throws(() => pinHighlightRules(registry, commented));
  assert.throws(() => pinHighlightRules(otherName, css));
});

test("FIND_PROSE_SELECTOR matches the class markdown.tsx puts on its body", () => {
  pinProseSelector(readSource(DOM_FILE), readSource(MARKDOWN_FILE));
});

test("control: a renamed body class or selector fails the pin", () => {
  const dom = readSource(DOM_FILE);
  const markdown = readSource(MARKDOWN_FILE);
  const renamedClass = markdown.replaceAll("markdown-body", "markdown-root");
  assert.notEqual(renamedClass, markdown, "markdown.tsx: no markdown-body");
  const renamedSelector = replaceOnce(
    dom,
    '".markdown-body"',
    '".markdown-bodies"',
  );
  assert.throws(() => pinProseSelector(dom, renamedClass));
  assert.throws(() => pinProseSelector(renamedSelector, markdown));
  // The old name kept only in a comment does not count.
  // A hit reaching from a code string's closing quote into a comment does not
  // count either.
  for (const tail of [
    '// className="markdown-body"',
    'const note = "x"; // was markdown-body "',
    'f("x" /* markdown-body */ "y");',
  ]) {
    const inComment = `${renamedClass}\n${tail}\n`;
    assert.ok(inComment.includes(tail), "control: no comment tail");
    assert.throws(() => pinProseSelector(dom, inComment), tail);
  }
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
  // `mod` also reads Meta: with the Windows key held the chord is not one of
  // the webview's five.
  assert.match(condition, /!\s*e\.metaKey\b/, "the guard needs Meta up");
  assert.doesNotMatch(
    condition,
    /\|\|/,
    "the guard's condition is one conjunction",
  );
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
  // Inserts right after the guard's opening brace.
  const at = source.indexOf("{", source.indexOf("NATIVE_FIND_KEYS.has(")) + 1;
  assert.ok(at > 0, "control: the guard's block was not found");
  for (const insert of [
    "e.stopPropagation();",
    "e.cancelBubble = true;",
    "return;",
  ])
    assert.throws(() =>
      pinFindKeyGuard(`${source.slice(0, at)}\n${insert}${source.slice(at)}`),
    );
  // The F7 guard above this one reads Meta too: the anchor takes the next line.
  const meta = "!e.metaKey &&\n      NATIVE_FIND_KEYS.has(";
  const mutations = [
    ['"mod+shift+g",', '"mod+shift+h",'],
    ["isWindows &&", ""],
    [meta, "NATIVE_FIND_KEYS.has("],
    [meta, "(!e.metaKey || e.ctrlKey) &&\n      NATIVE_FIND_KEYS.has("],
  ].map(([from, to]) => replaceOnce(source, from, to));
  for (const mutated of mutations)
    assert.throws(() => pinFindKeyGuard(mutated));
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
  "src/features/explore/ExploreDetail.tsx",
  "src/features/sessions/SessionConversation.tsx",
  "src/features/security-findings/FindingDetailView.tsx",
  "src/features/research/ResearchView.tsx",
  "src/features/plan/PlanView.tsx",
];
const FILTER_INPUTS = [
  "src/features/conversations/ConversationListPanel.tsx",
  "src/features/tags/TagsPanel.tsx",
  "src/features/discussions/DiscussionsPanel.tsx",
  "src/features/security-findings/FindingsPanel.tsx",
  "src/features/sessions/SessionList.tsx",
];
const SCOPE_MEMBERS = ["paneRef", "rootRef", "onPaneKeyDown", "bar"];

const maskedSource = (text) => maskNonCode(text.replace(/\r\n/g, "\n"), true);

function pinPaneHost(text, file) {
  const code = maskedSource(text);
  const calls = code.match(/\buseFindScope\(/g) ?? [];
  assert.equal(calls.length, 1, `${file}: calls useFindScope( exactly once`);
  const bound = /\bconst\s+(\w+)\s*=\s*useFindScope\(/.exec(code);
  assert.ok(bound, `${file}: binds useFindScope's result`);
  // The pane ref is read only on an element that also takes the pane keydown.
  const paneTags = [
    ...code.matchAll(
      new RegExp(`\\bonKeyDown=\\{\\s*${bound[1]}\\.onPaneKeyDown\\s*\\}`, "g"),
    ),
  ].map((m) => {
    const start = [...code.slice(0, m.index).matchAll(/<[A-Za-z][\w.]*/g)].at(
      -1,
    )?.index;
    assert.ok(start !== undefined, `${file}: pane keydown outside a tag`);
    return code.slice(start, tagEnd(code, start) + 1);
  });
  for (const [member, wired] of Object.entries(wiringShapes(code, bound[1])))
    assert.ok(
      (member === "paneRef" ? paneTags : [code]).some((text) =>
        wired.some((re) => re.test(text)),
      ),
      `${file}: .${member} is not wired`,
    );
}

/** Per member, the spellings that wire it (whitespace free): the pane ref
 *  attached as a JSX ref, directly or through one const alias, or called with
 *  its own parameter by an inline ref callback or by a `useCallback` const that
 *  a JSX ref attaches; the search root as a JSX ref; the keydown as the pane's
 *  onKeyDown; the bar rendered as a JSX child. A bare read or call wires
 *  nothing. */
function wiringShapes(code, find) {
  const alias = new RegExp(
    `\\bconst\\s+(\\w+)\\s*=\\s*${find}\\.paneRef\\s*;`,
  ).exec(code)?.[1];
  const target = alias ? `(?:${find}\\.paneRef|${alias})` : `${find}\\.paneRef`;
  // A one-parameter arrow, its parameter the last capture group; its body
  // starts right after the match.
  const arrow = `\\(\\s*(\\w+)\\s*(?::[^)]*)?\\)\\s*=>\\s*`;
  // Whether the arrow body at `at` calls the pane ref with `param`: anywhere in
  // a braced body (bounded by brace matching), or as an expression body.
  const passesParam = (text, at, param) => {
    const call = `${target}\\(\\s*${param}\\s*\\)`;
    if (text[at] !== "{") return new RegExp(`^${call}`).test(text.slice(at));
    const close = matchBrace(text, at);
    return close > at && new RegExp(`\\b${call}`).test(text.slice(at, close));
  };
  const arrows = (text, head) =>
    [...text.matchAll(new RegExp(`${head}${arrow}`, "g"))].filter((m) =>
      passesParam(text, m.index + m[0].length, m.at(-1)),
    );
  const paneRef = [
    new RegExp(`\\bref=\\{\\s*${target}\\s*\\}`),
    { test: (text) => arrows(text, "\\bref=\\{\\s*").length > 0 },
    {
      test: (text) =>
        arrows(code, "\\bconst\\s+(\\w+)\\s*=\\s*useCallback\\(\\s*").some(
          (m) => new RegExp(`\\bref=\\{\\s*${m[1]}\\s*\\}`).test(text),
        ),
    },
  ];
  return {
    paneRef,
    rootRef: [new RegExp(`\\bref=\\{\\s*${find}\\.rootRef\\s*\\}`)],
    onPaneKeyDown: [
      new RegExp(`\\bonKeyDown=\\{\\s*${find}\\.onPaneKeyDown\\s*\\}`),
    ],
    bar: [new RegExp(`[>}\\s]\\{\\s*${find}\\.bar\\s*\\}`)],
  };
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

/** Files outside the find module and the tests that call either hook;
 *  `overrides` swaps a file's text (a control's mutation). */
function hookCallers(overrides = {}) {
  const found = [];
  let scanned = 0;
  for (const [rel, text] of srcEntries(
    REPO_ROOT,
    (rel) =>
      !rel.startsWith("src/features/find/") && !rel.startsWith("src/test/"),
  )) {
    scanned++;
    const code = maskNonCode(
      readable(rel, overrides[rel] ?? text),
      rel.endsWith(".tsx"),
    );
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
  for (const member of SCOPE_MEMBERS) {
    const mutated = host.replaceAll(`find.${member}`, "find.other");
    assert.notEqual(mutated, host, `control: no find.${member} to rename`);
    assert.throws(() => pinPaneHost(mutated, "control"));
  }
  // A member still read but no longer wired fails, in every host.
  const unwire = {
    paneRef: [
      [/\bref=\{(\s*(?:find\.paneRef|findPaneRef)\s*)\}/g, "data-x={$1}"],
      [/\b(find\.paneRef|findPaneRef)\(/g, "void $1; ("],
    ],
    rootRef: [[/\bref=\{(\s*find\.rootRef\s*)\}/g, "data-x={$1}"]],
    onPaneKeyDown: [
      [/\bonKeyDown=\{(\s*find\.onPaneKeyDown\s*)\}/g, "onKeyUp={$1}"],
    ],
    bar: [[/\{(\s*find\.bar\s*)\}/g, "{void $1}"]],
  };
  for (const file of PANE_HOSTS) {
    const text = readSource(file);
    for (const member of SCOPE_MEMBERS) {
      let mutated = text;
      for (const [re, to] of unwire[member]) mutated = mutated.replace(re, to);
      assert.notEqual(mutated, text, `${file}: no ${member} wiring to unwire`);
      assert.throws(() => pinPaneHost(mutated, file), `${file}: ${member}`);
    }
  }
  for (const [from, to] of [
    ["useFindScope(", "useOtherScope("],
    ["= useFindScope(", "= useOtherScope(\n// useFindScope("],
  ]) {
    const mutated = replaceOnce(host, from, to);
    assert.throws(() => pinPaneHost(mutated, "control"), from);
  }
  // A ref no longer attached fails though a standalone call remains: a direct
  // ref, an inline ref callback, and a composed callback no ref attaches.
  for (const [file, from, to] of [
    [
      "src/features/help/HelpScreen.tsx",
      "ref={find.paneRef}",
      "data-x={find.paneRef}",
    ],
    [
      "src/features/issues/RemoteIssueView.tsx",
      "ref={(node) => {",
      "data-x={(node) => {",
    ],
    ["src/features/tags/TagDetailView.tsx", "ref={setReleaseRoot}", ""],
  ]) {
    const mutated = `${replaceOnce(readSource(file), from, to)}\nfind.paneRef(null);\n`;
    assert.throws(() => pinPaneHost(mutated, file), file);
  }
  // The ref moved to an inner element, away from the pane keydown, fails.
  const help = "src/features/help/HelpScreen.tsx";
  const moved = replaceOnce(
    replaceOnce(readSource(help), "ref={find.paneRef}", ""),
    "{find.bar}",
    "<div ref={find.paneRef} />{find.bar}",
  );
  assert.throws(() => pinPaneHost(moved, help), "ref on an inner element");
  // Positive: a composed ref with an expression body, or with an inner block
  // before the call, still wires.
  const finding = "src/features/security-findings/FindingDetailView.tsx";
  const composedBody =
    "=> {\n      hostRef(node);\n      findPaneRef(node);\n    },";
  for (const to of [
    "=> findPaneRef(node),",
    "=> {\n      if (node) {\n        hostRef(node);\n      }\n      findPaneRef(node);\n    },",
  ])
    pinPaneHost(replaceOnce(readSource(finding), composedBody, to), finding);
  for (const file of FILTER_INPUTS) {
    const mutated = replaceOnce(
      readSource(file),
      "onKeyDown={findFromFilter}",
      "",
    );
    assert.throws(() => pinFilterInput(mutated, file), file);
  }
  assert.throws(() => pinFilterInput("", "control"));
});

// Every file under src/ that imports the Markdown component (under any local
// name, as a namespace, or through a re-export under another name) is a pane
// host, sits under one (a host reaches it through its static or lazy imports),
// or is a named non-adopter.
const UNDER_HOST = {
  "src/components/markdown-editor.tsx": "src/features/pulls/RemotePrView.tsx",
  "src/features/conversations/LocalComment.tsx":
    "src/features/pulls/LocalPrView.tsx",
  "src/features/conversations/Thread.tsx":
    "src/features/pulls/RemotePrView.tsx",
  "src/features/pulls/PendingReviewBar.tsx":
    "src/features/pulls/RemotePrView.tsx",
  "src/features/pulls/PrReviewPanel.tsx": "src/features/pulls/RemotePrView.tsx",
  "src/features/pulls/ReviewHistory.tsx": "src/features/pulls/RemotePrView.tsx",
  "src/features/pulls/ReviewThreads.tsx": "src/features/pulls/RemotePrView.tsx",
  "src/features/pulls/ThoughtsDisclosure.tsx":
    "src/features/pulls/RemotePrView.tsx",
  "src/features/sessions/AgentNarration.tsx":
    "src/features/sessions/SessionConversation.tsx",
  "src/features/sessions/AgentTranscript.tsx":
    "src/features/sessions/SessionConversation.tsx",
};
const NON_ADOPTERS = {
  "src/features/actions/DebugJobDialog.tsx": "a dialog over a CI log",
  "src/features/automations/AutomationResultDialog.tsx":
    "a dialog showing one automation result",
  "src/features/diff/MarkdownPreview.tsx":
    "the diff pane's preview; diff find is a separate surface",
  "src/features/projects/BoardCard.tsx": "a board card, not a reading pane",
  "src/features/projects/ProjectStatusStrip.tsx":
    "a one-update strip over the board",
  "src/features/projects/TableCell.tsx": "a table cell, not a reading pane",
  "src/features/pulls/CommitComments.tsx":
    "commit comments in History and Compare, beside a diff",
  "src/features/updates/WhatsNew.tsx": "the release-notes dialog",
};

const NOT_MEMBER = "(?<![\\w$.])";
const MODULE_STATEMENT = new RegExp(
  `${NOT_MEMBER}(import|export)(?![\\w$])\\s*([\\w$\\s{},*]*?)\\s*\\bfrom\\s*(?=["'])`,
  "g",
);
const SIDE_EFFECT_IMPORT = new RegExp(
  `${NOT_MEMBER}import(?![\\w$])\\s*(?=["'])`,
  "g",
);
const LOCAL_EXPORT = new RegExp(
  `${NOT_MEMBER}export(?![\\w$])\\s*(type\\s+)?\\{([\\w$\\s,]*)\\}(?!\\s*from\\b)`,
  "g",
);
const DYNAMIC_IMPORT = new RegExp(`${NOT_MEMBER}import\\s*\\(\\s*`, "g");

/** `{ a, b as c, type d }` as `{ imported, local }` pairs, type-only ones
 *  dropped. */
function namedBindings(list) {
  const out = [];
  for (const part of list.split(",")) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length || words[0] === "type") continue;
    out.push({ imported: words[0], local: words.at(-1) });
  }
  return out;
}

/** An import or `export … from` clause: its named bindings, its namespace
 *  name, and whether it is a bare `*`; null when the clause is type-only. */
function clauseOf(clause) {
  if (/^type\s+\S/.test(clause)) return null;
  const braces = /\{([^}]*)\}/.exec(clause);
  const names = braces ? namedBindings(braces[1]) : [];
  const outside = clause.replace(/\{[^}]*\}/, "");
  const namespace = /\*\s*as\s+([\w$]+)/.exec(outside)?.[1] ?? null;
  const fallback = /^\s*([\w$]+)\s*(?:,|$)/.exec(outside)?.[1];
  if (fallback) names.push({ imported: "default", local: fallback });
  if (!names.length && !namespace && braces && /\btype\b/.test(braces[1]))
    return null;
  return { names, namespace, star: /\*/.test(outside) };
}

/** One file's imports and re-exports, read from its masked code (comments
 *  and string bodies blanked, the quotes kept) with each specifier sliced from
 *  the text at the same offsets. Type-only forms are dropped, and a dynamic
 *  import whose path isn't one literal is reported, since it can't be followed. */
function moduleRefs(rel, plain) {
  const code = maskNonCode(plain, rel.endsWith(".tsx"));
  const quoted = (at) => {
    const end = code.indexOf(code[at], at + 1);
    assert.ok(end > at, `${rel}: unclosed specifier at ${at}`);
    return { spec: plain.slice(at + 1, end), end };
  };
  const refs = [];
  for (const m of code.matchAll(MODULE_STATEMENT)) {
    const clause = clauseOf(m[2].trim());
    if (!clause) continue;
    const { spec } = quoted(m.index + m[0].length);
    refs.push({ kind: m[1], spec, ...clause });
  }
  for (const m of code.matchAll(SIDE_EFFECT_IMPORT)) {
    const { spec } = quoted(m.index + m[0].length);
    refs.push({
      kind: "import",
      spec,
      names: [],
      namespace: null,
      star: false,
    });
  }
  let variableImport = false;
  for (const m of code.matchAll(DYNAMIC_IMPORT)) {
    if (/\btypeof\s*$/.test(code.slice(0, m.index))) continue;
    const at = m.index + m[0].length;
    const { spec, end } = /["'`]/.test(code[at])
      ? quoted(at)
      : { spec: null, end: at };
    const tail = /^\s*[),]/.test(code.slice(end + 1));
    if (spec === null || spec.includes("${") || !tail) variableImport = true;
    else refs.push({ kind: "import", spec, dynamic: true, names: [] });
  }
  const localExports = [];
  for (const m of code.matchAll(LOCAL_EXPORT))
    if (!m[1]) localExports.push(...namedBindings(m[2]));
  return { refs, localExports, variableImport };
}

/** The src/ file a relative or `@/` specifier names, or null. */
function resolveSpec(files, rel, spec) {
  if (!/^(?:@\/|\.{1,2}\/)/.test(spec)) return null;
  const base = spec.startsWith("@/")
    ? `src/${spec.slice(2)}`
    : join(dirname(rel), spec).split("\\").join("/");
  // A `.js` / `.jsx` specifier names its TypeScript source, as tsc and Vite
  // resolve it.
  const source = base.replace(/\.jsx?$/, "");
  const candidates = ["", ".tsx", ".ts", "/index.tsx", "/index.ts"].map(
    (ext) => base + ext,
  );
  if (source !== base) candidates.push(`${source}.tsx`, `${source}.ts`);
  return candidates.find((p) => files.has(p)) ?? null;
}

/** Files under src/ (outside the Markdown component, the find module and the
 *  tests) that import the Markdown component, every file's resolved value
 *  imports, and the files holding a dynamic import that can't be followed;
 *  `overrides` swaps or adds a file's text. */
function markdownCensus(overrides = {}) {
  const files = new Map();
  for (const [rel, text] of srcEntries(REPO_ROOT)) files.set(rel, text);
  for (const [rel, text] of Object.entries(overrides)) files.set(rel, text);
  assert.ok(files.size > 100, `read only ${files.size} files under src/`);
  const parsed = new Map();
  const imports = new Map();
  const variableImports = new Set();
  for (const [rel, text] of files) {
    if (rel.startsWith("src/test/")) continue;
    const info = moduleRefs(rel, readable(rel, text));
    for (const ref of info.refs) ref.target = resolveSpec(files, rel, ref.spec);
    parsed.set(rel, info);
    imports.set(
      rel,
      new Set(info.refs.map((ref) => ref.target).filter(Boolean)),
    );
    if (info.variableImport) variableImports.add(rel);
  }
  // Export names that stand for the component, per module, to a fixpoint.
  const denotes = new Map([[MARKDOWN_FILE, new Set(["Markdown"])]]);
  const importers = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    const add = (rel, name) => {
      const names = denotes.get(rel) ?? new Set();
      denotes.set(rel, names);
      if (names.has(name)) return;
      names.add(name);
      grew = true;
    };
    for (const [rel, { refs, localExports }] of parsed) {
      const locals = new Set();
      for (const ref of refs) {
        const names = ref.target ? denotes.get(ref.target) : undefined;
        if (!names?.size) continue;
        const named = ref.names.filter((b) => names.has(b.imported));
        if (ref.kind === "import") {
          if (ref.dynamic || ref.namespace || named.length) importers.add(rel);
          for (const b of named) locals.add(b.local);
        } else {
          if (ref.namespace) add(rel, ref.namespace);
          else if (ref.star) for (const name of names) add(rel, name);
          for (const b of named) add(rel, b.local);
        }
      }
      for (const b of localExports)
        if (locals.has(b.imported)) add(rel, b.local);
    }
  }
  const renderers = [...importers].filter(
    (rel) =>
      !rel.startsWith("src/features/find/") &&
      !rel.startsWith("src/components/markdown/"),
  );
  return { renderers: renderers.sort(), imports, variableImports };
}

/** Every file `from` reaches through the import graph, itself included. */
function reachable(imports, from) {
  const seen = new Set([from]);
  const queue = [from];
  while (queue.length)
    for (const next of imports.get(queue.shift()) ?? [])
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
  return seen;
}

/** Whether `from` reaches `to` through the import graph. */
const reaches = (imports, from, to) =>
  from !== to && reachable(imports, from).has(to);

function pinMarkdownCensus({ renderers, imports, variableImports }) {
  for (const host of PANE_HOSTS)
    for (const file of reachable(imports, host))
      assert.ok(
        !variableImports.has(file),
        `${file}: a dynamic import under ${host} has a variable path the census can't follow`,
      );
  const listed = [
    ...PANE_HOSTS.filter((f) => renderers.includes(f)),
    ...Object.keys(UNDER_HOST),
    ...Object.keys(NON_ADOPTERS),
  ];
  assert.deepEqual(
    renderers.filter((f) => !listed.includes(f)),
    [],
    "renders Markdown but is no host, under none and not a named non-adopter",
  );
  assert.deepEqual(
    [...Object.keys(UNDER_HOST), ...Object.keys(NON_ADOPTERS)].filter(
      (f) => !renderers.includes(f),
    ),
    [],
    "listed but renders no Markdown",
  );
  for (const [file, host] of Object.entries(UNDER_HOST)) {
    assert.ok(PANE_HOSTS.includes(host), `${file}: ${host} is no pane host`);
    assert.ok(
      reaches(imports, host, file),
      `${file}: ${host} never reaches it`,
    );
  }
}

test("every Markdown renderer under src/ is a host, under one, or named", () => {
  const census = markdownCensus();
  pinMarkdownCensus(census);
  assert.equal(census.renderers.length, 29, census.renderers.join("\n"));
});

test("control: an unlisted Markdown renderer or a host-less entry fails", () => {
  const stray = "src/features/zz-stray/StrayNote.tsx";
  const withStray = markdownCensus({
    [stray]:
      'import { Markdown } from "@/components/markdown/markdown";\nexport const S = () => <Markdown source="x" />;\n',
  });
  assert.ok(withStray.renderers.includes(stray), "the stray file was read");
  assert.throws(() => pinMarkdownCensus(withStray), /no host, under none/);
  const census = markdownCensus();
  census.imports.set(
    "src/features/pulls/RemotePrView.tsx",
    new Set(), // the host no longer imports anything
  );
  assert.throws(() => pinMarkdownCensus(census), /never reaches it/);
});

const STRAY_DIR = "src/features/zz-stray";
const MD_SPEC = '"@/components/markdown/markdown"';

test("the census finds a renderer by its import, whatever the local name", () => {
  const files = {
    [`${STRAY_DIR}/Alias.tsx`]: `import { Markdown as Md } from ${MD_SPEC};\nexport const A = () => <Md source="x" />;\n`,
    [`${STRAY_DIR}/Ns.tsx`]:
      'import * as M from "../../components/markdown/markdown";\nexport const N = () => <M.Markdown source="x" />;\n',
    [`${STRAY_DIR}/index.ts`]: `export { Markdown as Prose } from ${MD_SPEC};\n`,
    [`${STRAY_DIR}/ViaBarrel.tsx`]:
      'import { Prose } from "./index";\nexport const B = () => <Prose source="x" />;\n',
    [`${STRAY_DIR}/Local.tsx`]: `import { Markdown as L } from ${MD_SPEC};\nexport { L as Body };\n`,
    [`${STRAY_DIR}/ViaLocal.tsx`]:
      'import { Body } from "./Local";\nexport const C = () => <Body source="x" />;\n',
    [`${STRAY_DIR}/JsExt.tsx`]:
      'import { Markdown } from "@/components/markdown/markdown.js";\nexport const J = () => <Markdown source="x" />;\n',
    [`${STRAY_DIR}/JsxExt.tsx`]:
      'import { Markdown } from "../../components/markdown/markdown.jsx";\nexport const K = () => <Markdown source="x" />;\n',
    [`${STRAY_DIR}/Lazy.tsx`]:
      'const P = lazy(() => import("@/components/markdown/markdown").then((m) => ({ default: m.Markdown })));\n',
  };
  const { renderers } = markdownCensus(files);
  for (const file of Object.keys(files))
    assert.equal(
      renderers.includes(file),
      file !== `${STRAY_DIR}/index.ts`,
      file,
    );
});

test("type-only imports, comments and strings neither render nor link", () => {
  const files = {
    [`${STRAY_DIR}/TypeOnly.tsx`]: `import type { Markdown } from ${MD_SPEC};\nimport { type Markdown as M2 } from ${MD_SPEC};\nexport type T = typeof import(${MD_SPEC});\n`,
    [`${STRAY_DIR}/Text.tsx`]: `// import { Markdown } from ${MD_SPEC};\nexport const s = 'import { Markdown } from ${MD_SPEC}';\nexport const t = "<Markdown x/>";\n`,
  };
  const { renderers, imports } = markdownCensus(files);
  for (const file of Object.keys(files)) {
    assert.equal(renderers.includes(file), false, file);
    assert.deepEqual([...imports.get(file)], [], file);
  }
  // Control: the same specifier as a value import links and renders.
  const plain = `${STRAY_DIR}/Plain.tsx`;
  const census = markdownCensus({
    [plain]: `import { Markdown } from ${MD_SPEC};\n`,
  });
  assert.ok(census.renderers.includes(plain));
  assert.deepEqual([...census.imports.get(plain)], [MARKDOWN_FILE]);
});

test("a variable-path dynamic import under a host fails, naming the file", () => {
  const dyn = `${STRAY_DIR}/Dyn.tsx`;
  const host = "src/features/pulls/RemotePrView.tsx";
  const dynText = "export const load = (p: string) => import(p);\n";
  const hostText = readSource(host);
  const linked = `${hostText}\nimport "@/features/zz-stray/Dyn";\n`;
  const census = markdownCensus({ [dyn]: dynText, [host]: linked });
  assert.ok(census.imports.get(host).has(dyn), "the host imports the file");
  assert.ok(census.variableImports.has(dyn), "the import was read as variable");
  assert.throws(
    () => pinMarkdownCensus(census),
    /zz-stray\/Dyn\.tsx: a dynamic import under .*RemotePrView/,
  );
  // Control: the same file reached by no host passes.
  assert.doesNotThrow(() =>
    pinMarkdownCensus(markdownCensus({ [dyn]: dynText })),
  );
  // A template with an interpolation is variable; a literal path is an edge.
  for (const text of ["import(`./x/$" + "{n}`);\n", "import(base + 'x');\n"])
    assert.ok(markdownCensus({ [dyn]: text }).variableImports.has(dyn), text);
  const lit = markdownCensus({ [dyn]: `import(${MD_SPEC});\n` });
  assert.equal(lit.variableImports.has(dyn), false);
  assert.deepEqual([...lit.imports.get(dyn)], [MARKDOWN_FILE]);
});

test("control: a listed host without its useFindScope call fails the roster", () => {
  const roster = [...PANE_HOSTS, ...FILTER_INPUTS].sort();
  for (const file of PANE_HOSTS.slice(-5)) {
    const mutated = replaceOnce(
      readSource(file),
      "useFindScope(",
      "useOtherScope(",
    );
    const callers = hookCallers({ [file]: mutated });
    assert.throws(() => assert.deepEqual(callers, roster), file);
  }
});
