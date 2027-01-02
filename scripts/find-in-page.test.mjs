// Pins find in page (src/features/find/), in four groups.
// Group 1: the pure engine in find-text.ts, its matching rules under Match
// case and Match whole word, case folding (the SIMPLE_FOLDS table included),
// the whitespace rule (folded per block, never inside `<pre>`), and the index
// and scroll helpers, with the line search a text source runs held equal to
// findMatches; each option rule runs beside the other value of the
// option as its control, and the folds have in-memory mutation controls (the
// module re-loaded with a fold changed or removed).
// Group 3: the names shared across files: the two highlight names in
// highlight-registry.ts and their `::highlight()` rules in App.css, the ones
// for a textarea's mirror included, keyed on find-dom.ts's attribute, and
// the mark classes a text source draws with.
// Group 4: the Windows find-key guard in hotkeys.tsx.
// Group 2: the adopters: outside src/features/find/ and src/test/, only the
// PANE_HOSTS and FILTER_INPUTS roster files import or call the find hooks, and every
// Markdown renderer under src/ is a pane host, sits under one, or is a named
// non-adopter. How each roster file wires its hook's result in JSX is pinned
// by scripts/find-in-page-wiring.test.mjs, which reads both rosters from here.
//
// src/test/find-in-page-markdown-root.test.tsx checks the prose selector
// against the rendered Markdown root.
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
import { dirname, join, posix, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as engine from "../src/features/find/find-text.ts";
import {
  literalStrings,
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

const DIFF_COLOUR = "(?:\\x1b\\[\\d+m)*";
/** Matches node's deep-equal diff line for `entry` under `sign` (+ for an
 *  actual-only entry, - for an expected-only one). Colour codes wrap the sign
 *  when stderr takes colour (FORCE_COLOR, or a colour terminal). */
function diffLineRe(sign, entry) {
  const mark = `${DIFF_COLOUR}${RegExp.escape(sign)}${DIFF_COLOUR}`;
  const quoted = `'${RegExp.escape(entry)}'`;
  return new RegExp(`strictly deep-equal[\\s\\S]*\\n${mark}\\s+${quoted}`);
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

test("whole word: a rejected candidate ends at its word, not at its end", () => {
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
    replaceOnce(source, "from = wordEnd(hay, at);", "from = end;"),
  );
  assert.equal(
    skipping.findMatches(doc(block("xa-a-a")), "a-a", WORD).length,
    0,
  );
});

test("whole word: a candidate cut off by a word leaves the next one that starts in it", () => {
  const starts = (text, query) =>
    engine
      .findMatches(doc(block(text)), query, WORD)
      .map((s) => s.start.offset);
  assert.deepEqual(starts("ab ab a", "ab a"), [3]);
  assert.deepEqual(starts("a-a-ab a-a", "a-a"), [0, 7]);
  assert.deepEqual(starts("#a#ab #a", "#a"), [0, 6]);
});

/** The engine as it is, but that a rejected candidate advances by one code
 *  point: slow over a long word, and right by its simplicity. */
const letterByLetter = (source) => {
  const step = "from = at + firstCodePoint(hay.slice(at, at + 2)).length;";
  const plain = replaceOnce(source, "from = wordEnd(hay, at);", step);
  return replaceOnce(plain, "from = wordEnd(hay, end) - needle.length;", step);
};

/** Texts and queries by a fixed seed: letters, digits, `_`, a mark, pairs and
 *  their halves. Half the queries are cut from their text. */
function* randomSearches(count) {
  let state = 20261231;
  const below = (n) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % n;
  };
  const half = String.fromCharCode(0xd801);
  const alphabets = [
    ["a", "b", " "],
    ["a", "-"],
    ["a", "A", "_", "1", " ", "."],
    ["a", cps(0x301), "e", " "],
    [cps(0x10400), cps(0x10428), cps(0x1f600), "a", " "],
    [half, String.fromCharCode(0xdc28), "a", " "],
  ];
  for (let i = 0; i < count; i++) {
    const letters = alphabets[below(alphabets.length)];
    const text = (n) =>
      Array.from({ length: n }, () => letters[below(letters.length)]).join("");
    const line = text(below(40));
    const at = below(line.length + 1);
    const query = below(2)
      ? line.slice(at, at + 1 + below(9))
      : text(1 + below(5));
    yield { line, query, options: below(2) ? WORD : BOTH };
  }
}

/** The first of the searches that the two engines answer apart. */
function firstDifference(one, other) {
  let hits = 0;
  for (const search of randomSearches(20_000)) {
    const { line, query, options } = search;
    const a = one.findInLines([line], query, options).starts;
    const b = other.findInLines([line], query, options).starts;
    hits += a.length;
    if (a.join() !== b.join()) return search;
  }
  assert.ok(hits > 10_000, `${hits} matches`);
  return null;
}

test("whole word: skipping a word finds what going letter by letter finds", async () => {
  const slow = await mutatedEngine(letterByLetter);
  assert.equal(firstDifference(engine, slow), null);
  // Behind the word a candidate runs on into, one that starts ahead of it is missed.
  const rash = await mutatedEngine((source) =>
    replaceOnce(
      source,
      "from = wordEnd(hay, end) - needle.length;",
      "from = wordEnd(hay, end);",
    ),
  );
  assert.notEqual(firstDifference(rash, slow), null);
});

test("whole word: a long query in one long word is compared once", () => {
  const line = "a".repeat(2_000_000);
  // The best of three, so that one pause of the machine isn't taken for the search.
  const took = [1, 2, 3].map(() => {
    const start = performance.now();
    const found = engine.findInLines([line], line.slice(0, 4_000), BOTH);
    assert.equal(found.count, 0);
    return performance.now() - start;
  });
  assert.ok(Math.min(...took) < 400, `${took} ms`);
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

/** Each SIMPLE_FOLDS row folds a code point to another one that `/iu` treats
 *  as the same letter, one code unit each side, offsets kept. The target is
 *  matched as a `\u{...}` escape, so a row mapped to a regex metacharacter
 *  fails instead of matching as syntax. */
function pinFoldRows(impl) {
  assert.equal(impl.SIMPLE_FOLDS.size, 24);
  const backslash = String.fromCharCode(92);
  for (const [from, to] of impl.SIMPLE_FOLDS) {
    const name = from.codePointAt(0).toString(16);
    assert.equal(from.length, 1, name);
    assert.equal(to.length, 1, name);
    assert.notEqual(to, from, `${name}: folds to itself`);
    const escaped = `${backslash}u{${to.codePointAt(0).toString(16)}}`;
    assert.ok(
      new RegExp(escaped, "iu").test(from),
      `${name}: /iu does not match its target`,
    );
    const spans = impl.findMatches(doc(block(`a${from}b`)), `a${to}b`, OFF);
    assert.deepEqual(
      spans,
      [{ start: { piece: 0, offset: 0 }, end: { piece: 0, offset: 3 } }],
      name,
    );
    const inner = impl.findMatches(doc(block(`x${from}y`)), to, OFF);
    assert.deepEqual(
      inner,
      [{ start: { piece: 0, offset: 1 }, end: { piece: 0, offset: 2 } }],
      name,
    );
  }
}

test("case folding: every simple-fold row keeps its length and offsets", () => {
  pinFoldRows(engine);
});

test("control: a fold row mapped to a regex metacharacter or to itself fails", async () => {
  for (const [to, message] of [
    ["0x2e", / b5: \/iu does not match its target$/],
    ["0x5e", / b5: \/iu does not match its target$/],
    ["0x24", / b5: \/iu does not match its target$/],
    ["0x7c", / b5: \/iu does not match its target$/],
    ["0xb5", / b5: folds to itself$/],
  ]) {
    const mutated = await mutatedEngine((source) =>
      replaceOnce(source, "[0xb5, 0x3bc],", `[0xb5, ${to}],`),
    );
    assert.throws(() => pinFoldRows(mutated), message, to);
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

/** `lines` as findMatches reads a file: one `<pre>` block per line. */
const linePieces = (lines) =>
  lines.map((text) => ({ text, pre: true, breakBefore: true }));

/** What findInLines found, spelled as findMatches spells it. */
function lineSpans(found) {
  return Array.from(found.lines, (piece, i) => ({
    start: { piece, offset: found.starts[i] },
    end: { piece, offset: found.starts[i] + found.length },
  }));
}

const DOTTED_I = cps(0x130);
const ASTRAL_LETTER = cps(0x1d400);

// [name, lines, query, matches with both options off]
const LINE_CASES = [
  ["no lines", [], "foo", 0],
  ["empty lines", ["", "foo", "", ""], "foo", 1],
  ["a query equal to a whole line", ["foo bar", "foo"], "foo bar", 1],
  ["a query longer than its line", ["fo", "o", "foo"], "foo", 1],
  ["overlapping candidates", ["aaa", "aaaa"], "aa", 3],
  [
    "final and capital sigma",
    [`${CAP_LOGO}${CAP_SIGMA}`, `x ${LOGO}${FINAL}`],
    `${LOGO}${SMALL_SIGMA}`,
    2,
  ],
  ["the micro sign", [cps(0x31, 0xb5, 0x6d), "1m"], cps(0x3bc, 0x6d), 1],
  ["U+0130 before a match", [`${DOTTED_I}${DOTTED_I} Foo`], "foo", 1],
  ["a query holding U+0130", [`a${DOTTED_I}b`, "aib"], `A${DOTTED_I}`, 1],
  [
    "an astral letter beside a match",
    [`${ASTRAL_LETTER}foo`, `foo${ASTRAL_LETTER} foo`],
    "foo",
    3,
  ],
  ["whole words at both ends", ["foo x foo", "xfoo foox", "foo"], "foo", 5],
  ["a leading space in the query", ["foo", " foo", "x  foo"], " foo", 2],
  ["a trailing space in the query", ["foo ", "foo", "foo  x"], "foo ", 2],
  ["a whitespace run and a tab", ["a  b", "a b", "a\tb"], "a  b", 1],
  ["capitals in the query and the text", ["Foo foo", "FOO"], "FOO", 3],
  ["a rejected candidate's own text", ["xa-a-a"], "a-a", 1],
  ["a blank query", ["a b", "  "], "  ", 0],
  ["an empty query", ["a b"], "", 0],
  ["1,025 matches", ["x".repeat(1000), "", "x".repeat(25)], "x", 1025],
  ["2,049 matches", ["x".repeat(1024), "x".repeat(1025)], "x", 2049],
];

for (const [name, lines, query, count] of LINE_CASES) {
  test(`findInLines equals findMatches over <pre> lines: ${name}`, () => {
    for (const options of [OFF, CASE, WORD, BOTH]) {
      const found = engine.findInLines(lines, query, options);
      const spans = engine.findMatches(linePieces(lines), query, options);
      assert.deepEqual(lineSpans(found), spans, JSON.stringify(options));
      assert.ok(found.lines instanceof Int32Array);
      assert.ok(found.starts instanceof Int32Array);
      assert.equal(found.count, spans.length);
      assert.equal(found.lines.length, found.count);
      assert.equal(found.starts.length, found.count);
      assert.equal(found.length, query.length);
      assert.ok(found.lines.every((l, i, all) => i === 0 || all[i - 1] <= l));
    }
    assert.equal(engine.findInLines(lines, query, OFF).count, count);
  });
}

test("findInLines: one array searched with Match case off, on, then off", () => {
  const lines = ["Foo foo", "FOO", `${CAP_SIGMA}foo`];
  const count = (query, options) =>
    engine.findInLines(lines, query, options).count;
  for (let i = 0; i < 2; i++) {
    assert.equal(count("foo", OFF), 4);
    assert.equal(count("foo", CASE), 2);
    assert.equal(count("Foo", CASE), 1);
    assert.equal(count(SMALL_SIGMA, CASE), 0);
    assert.equal(count(SMALL_SIGMA, OFF), 1);
  }
  // Another array of the same length reads none of the first one's lines.
  assert.equal(engine.findInLines(["bar", "bar", "bar"], "foo", OFF).count, 0);
});

/** ASCII runs, empty ones too, between characters whose fold isn't the plain lower case of a run. */
function mixedLines(count) {
  let seed = 1;
  const next = (below) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  const ODD = [
    DOTTED_I,
    CAP_SIGMA,
    FINAL,
    SMALL_SIGMA,
    cps(0xb5), // micro sign
    cps(0x1e9b), // long s with dot above
    cps(0x307), // combining dot above
    cps(0x10400), // an astral capital
    cps(0x212a), // Kelvin sign
    cps(0xdf), // sharp s
  ];
  return Array.from({ length: count }, () => {
    let line = "";
    for (let part = next(8); part >= 0; part--) {
      line += "aAkKsS I".slice(next(8), next(9));
      for (let odd = next(3); odd > 0; odd--) line += ODD[next(ODD.length)];
    }
    return line;
  });
}

/** Where findInLines and findMatches differ over `lines`, each searched for pieces of itself. */
function differences(impl, lines) {
  const wrong = [];
  for (const line of lines) {
    const points = [...line];
    for (let at = 0; at < points.length; at += 2) {
      const query = points.slice(at, at + 2).join("");
      const inLines = lineSpans(impl.findInLines([line], query, OFF));
      const spans = impl.findMatches(linePieces([line]), query, OFF);
      if (JSON.stringify(inLines) !== JSON.stringify(spans))
        wrong.push([line, query]);
    }
  }
  return wrong;
}

test("findInLines folds a line of ASCII and other runs as findMatches does", () => {
  assert.deepEqual(differences(engine, mixedLines(3_000)), []);
});

test("control: an engine lower-casing every run natively differs", async () => {
  const native = await mutatedEngine((source) =>
    replaceOnce(
      source,
      "NON_ASCII.test(run) ? fold(run) : run.toLowerCase()",
      "run.toLowerCase()",
    ),
  );
  assert.notEqual(differences(native, mixedLines(300)).length, 0);
});

test("one accent in a very long line costs its first search little", () => {
  const line = `${"Ab".repeat(2_000_000)}${cps(0xe9)}`;
  // The best of three, so that one pause of the machine isn't taken for the search. A new array
  // each time: a searched one keeps its folded line.
  const took = [1, 2, 3].map(() => {
    const start = performance.now();
    const found = engine.findInLines([line], `B${cps(0xc9)}`, OFF);
    assert.equal(found.count, 1);
    return performance.now() - start;
  });
  assert.ok(Math.min(...took) < 150, `${took} ms`);
});

test("a very long line without an ASCII character is searched too", () => {
  const line = cps(0x416).repeat(9_000_000);
  const found = engine.findInLines([line], `${cps(0x436)}x`, OFF);
  assert.equal(found.count, 0);
});

test("control: an engine reading folded lines under Match case overcounts", async () => {
  const folding = await mutatedEngine((source) =>
    replaceOnce(source, "if (!options.matchCase) {", "{"),
  );
  assert.equal(folding.findInLines(["Foo foo"], "foo", CASE).count, 2);
});

test("control: findInLines and findMatches run one scan", async () => {
  const skipping = await mutatedEngine((source) =>
    replaceOnce(source, "from = wordEnd(hay, at);", "from = end;"),
  );
  assert.equal(engine.findInLines(["xa-a-a"], "a-a", WORD).count, 1);
  assert.equal(skipping.findInLines(["xa-a-a"], "a-a", WORD).count, 0);
});

test("lineMatchRange: first, last, between, none and past the end", () => {
  const found = engine.findInLines(
    ["foo foo", "none", "foo", "none", "foo foo foo"],
    "foo",
    OFF,
  );
  const range = (line) => engine.lineMatchRange(found, line);
  assert.deepEqual(range(0), { first: 0, end: 2 });
  assert.deepEqual(range(1), { first: 2, end: 2 });
  assert.deepEqual(range(2), { first: 2, end: 3 });
  assert.deepEqual(range(3), { first: 3, end: 3 });
  assert.deepEqual(range(4), { first: 3, end: 6 });
  assert.deepEqual(range(5), { first: 6, end: 6 });
  const empty = engine.findInLines(["foo"], "bar", OFF);
  assert.deepEqual(engine.lineMatchRange(empty, 0), { first: 0, end: 0 });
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
const CSS_FILE = "src/App.css";
const FIND_DOM_FILE = "src/features/find/find-dom.ts";
const MARKDOWN_FILE = "src/components/markdown/markdown.tsx";

/** The string value of `export const <name> = "...";`, exactly once. */
function exportedString(source, file, name) {
  const re = new RegExp(`export const ${name} = "([^"\\n]+)";`, "g");
  const hits = [...source.matchAll(re)];
  assert.equal(hits.length, 1, `${file}: expected one \`${name}\``);
  return hits[0][1];
}

/** Each highlight name has exactly two rules in the CSS, comments ignored: the
 *  base one, and one for the text of a textarea's mirror, which draws no words
 *  of its own (the textarea on top does) and tints the current match lightly
 *  enough for them to stay legible. */
function pinHighlightRules(registry, css, findDom) {
  const plainCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const attr = exportedString(findDom, FIND_DOM_FILE, "FIND_MIRROR_ATTR");
  const mirrored = `[${attr}] pre`;
  for (const name of ["FIND_HIGHLIGHT", "FIND_HIGHLIGHT_CURRENT"]) {
    const value = exportedString(registry, REGISTRY_FILE, name);
    const pseudo = `::highlight(${value})`;
    const parts = plainCss.split(pseudo);
    const rules = parts.slice(1).map((after, i) => ({
      // What the pseudo-element is attached to, back to the previous rule.
      on: /[^{};]*$/.exec(parts[i])[0].trim(),
      body: /^\s*\{([^}]*)\}/.exec(after)?.[1],
    }));
    const base = rules.filter((r) => r.on === "");
    const scoped = rules.filter((r) => r.on === mirrored);
    assert.equal(base.length, 1, `${CSS_FILE}: expected one ${pseudo}`);
    assert.equal(
      scoped.length,
      1,
      `${CSS_FILE}: expected one ${mirrored}${pseudo}`,
    );
    assert.equal(
      rules.length,
      2,
      `${CSS_FILE}: ${pseudo} is ruled on something else too`,
    );
    for (const { on, body } of rules)
      assert.ok(body, `${CSS_FILE}: ${on}${pseudo} needs a rule body`);
    // Every match carries a cue beyond colour: its rule draws an underline.
    assert.match(
      base[0].body,
      /(?:^|[;\s])text-decoration\s*:\s*underline\b/,
      `${CSS_FILE}: ${pseudo} must underline`,
    );
    assert.match(
      scoped[0].body,
      /(?:^|[;\s])color\s*:\s*transparent\s*;/,
      `${CSS_FILE}: ${mirrored}${pseudo} must draw no text`,
    );
    if (name === "FIND_HIGHLIGHT_CURRENT")
      assert.match(
        scoped[0].body,
        /(?:^|[;\s])background-color\s*:\s*color-mix\(\s*in oklab,\s*var\(--primary\) 35%,\s*var\(--popover\)\s*\)\s*;/,
        `${CSS_FILE}: ${mirrored}${pseudo} must tint, 35% over --popover`,
      );
  }
}

test("the highlight names match their App.css rules", () => {
  pinHighlightRules(
    readSource(REGISTRY_FILE),
    readSource(CSS_FILE),
    readSource(FIND_DOM_FILE),
  );
});

test("control: a highlight rule without its underline fails the pin", () => {
  const registry = readSource(REGISTRY_FILE);
  const findDom = readSource(FIND_DOM_FILE);
  const css = lf(readSource(CSS_FILE));
  for (const [name, message] of [
    ["gd-find", /::highlight\(gd-find\) must underline/],
    ["gd-find-current", /::highlight\(gd-find-current\) must underline/],
  ]) {
    // At the start of a line: the base rule, not the mirror's.
    const header = `\n::highlight(${name}) {`;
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
          findDom,
        ),
      message,
      name,
    );
  }
});

/** The declaration each utility in a mark's class string compiles to. */
const MARK_DECLARATIONS = {
  "bg-accent": "background-color: var(--accent)",
  "bg-primary": "background-color: var(--primary)",
  "text-accent-foreground": "color: var(--accent-foreground)",
  "text-primary-foreground": "color: var(--primary-foreground)",
  underline: "text-decoration: underline",
  "decoration-1": "text-decoration-thickness: 1px",
  "decoration-2": "text-decoration-thickness: 2px",
  "decoration-primary": "text-decoration-color: var(--primary)",
};

/** A source's own marks look as the base `::highlight()` rules paint: each
 *  class string's utilities are exactly its rule's declarations. */
function pinMarkClasses(registry, css) {
  const plainCss = lf(css).replace(/\/\*[\s\S]*?\*\//g, "");
  for (const [constant, name] of [
    ["FIND_MARK_CLASS", "gd-find"],
    ["FIND_MARK_CURRENT_CLASS", "gd-find-current"],
  ]) {
    const value = new RegExp(
      `export const ${constant} =\\s*"([^"\\n]+)";`,
    ).exec(registry)?.[1];
    assert.ok(value, `${REGISTRY_FILE}: no ${constant}`);
    const rule = `::highlight(${name})`;
    const body = plainCss.split(`\n${rule} {`)[1]?.split("}")[0];
    assert.ok(body, `${CSS_FILE}: no ${rule}`);
    const declared = body
      .split(";")
      .map((d) => d.trim().replace(/\s+/g, " "))
      .filter(Boolean);
    const worn = value.split(" ").map((token) => {
      assert.ok(
        Object.hasOwn(MARK_DECLARATIONS, token),
        `${constant}: ${token} isn't in the table`,
      );
      return MARK_DECLARATIONS[token];
    });
    assert.deepEqual(
      worn.sort(),
      declared.sort(),
      `${constant} differs from ${rule}`,
    );
  }
}

test("a source's mark classes match the highlight rules", () => {
  pinMarkClasses(readSource(REGISTRY_FILE), readSource(CSS_FILE));
});

test("control: a mark class with a token dropped or swapped fails the pin", () => {
  const registry = readSource(REGISTRY_FILE);
  const css = readSource(CSS_FILE);
  for (const [from, to, message] of [
    [
      " decoration-1 decoration-primary",
      " decoration-1",
      /^FIND_MARK_CLASS differs from ::highlight\(gd-find\)/,
    ],
    [
      "bg-accent text-accent-foreground",
      "bg-primary text-accent-foreground",
      /^FIND_MARK_CLASS differs from ::highlight\(gd-find\)/,
    ],
    [
      "underline decoration-2",
      "underline decoration-1",
      /^FIND_MARK_CURRENT_CLASS differs from ::highlight\(gd-find-current\)/,
    ],
    [
      "text-primary-foreground underline",
      "text-primary-foreground",
      /^FIND_MARK_CURRENT_CLASS differs from ::highlight\(gd-find-current\)/,
    ],
  ]) {
    const mutated = replaceOnce(registry, from, to);
    assert.throws(() => pinMarkClasses(mutated, css), { message }, to);
  }
});

test("control: a renamed or commented-out rule fails the pin", () => {
  const registry = readSource(REGISTRY_FILE);
  const findDom = readSource(FIND_DOM_FILE);
  const css = readSource(CSS_FILE);
  // Each mutation is made (and asserted) outside the throws, so a missing
  // anchor fails the control instead of passing it.
  const renamed = replaceOnce(
    css,
    "\n::highlight(gd-find-current) {",
    "\n::highlight(gd-other) {",
  );
  const commented = replaceOnce(
    css,
    "\n::highlight(gd-find) {",
    "\n/* ::highlight(gd-find) */ .x {",
  );
  const otherName = replaceOnce(registry, '"gd-find"', '"gd-found"');
  assert.throws(
    () => pinHighlightRules(registry, renamed, findDom),
    /expected one ::highlight\(gd-find-current\)/,
  );
  assert.throws(
    () => pinHighlightRules(registry, commented, findDom),
    /expected one ::highlight\(gd-find\)/,
  );
  assert.throws(
    () => pinHighlightRules(otherName, css, findDom),
    /expected one ::highlight\(gd-found\)/,
  );
});

test("control: a mirror rule that is missing, elsewhere or draws text fails the pin", () => {
  const registry = readSource(REGISTRY_FILE);
  const findDom = readSource(FIND_DOM_FILE);
  const css = lf(readSource(CSS_FILE));
  const fails = (mutated, message, dom = findDom) =>
    assert.throws(
      () => pinHighlightRules(registry, mutated, dom),
      (e) => {
        assert.ok(e.message.includes(message), `${e.message} / ${message}`);
        return true;
      },
    );
  for (const name of ["gd-find", "gd-find-current"]) {
    const selector = `[data-find-mirror] pre::highlight(${name})`;
    const at = css.indexOf(`${selector} {`);
    assert.ok(at >= 0, `${CSS_FILE}: no ${selector}`);
    const end = css.indexOf("}", at) + 1;
    const rule = css.slice(at, end);
    const withRule = (next) => css.slice(0, at) + next + css.slice(end);
    const none = `expected one ${selector}`;
    fails(withRule(""), none);
    fails(withRule(replaceOnce(rule, "data-find-mirror", "data-other")), none);
    // On the marked element the rule would only inherit, and lose.
    fails(withRule(replaceOnce(rule, "] pre::", "]::")), none);
    fails(withRule(rule + rule), none);
    fails(
      withRule(replaceOnce(rule, "\n  color: transparent;", "")),
      `${selector} must draw no text`,
    );
    fails(
      `${css}\n.other::highlight(${name}) {\n  color: red;\n}\n`,
      `::highlight(${name}) is ruled on something else too`,
    );
  }
  fails(
    replaceOnce(css, "var(--primary) 35%, var(--popover)", "var(--primary)"),
    "must tint, 35% over --popover",
  );
  // The attribute comes from find-dom.ts, so renaming it there alone fails.
  fails(
    css,
    "expected one [data-renamed] pre::highlight(gd-find)",
    replaceOnce(findDom, '"data-find-mirror"', '"data-renamed"'),
  );
});

test("an unreadable or empty source fails", () => {
  assert.throws(
    () => readSource("src/features/find/missing-file.ts"),
    /ENOENT.*missing-file\.ts/,
  );
  assert.throws(
    () => exportedString("", "empty", "FIND_HIGHLIGHT"),
    /empty: expected one `FIND_HIGHLIGHT`/,
  );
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
    assert.throws(
      () =>
        pinFindKeyGuard(`${source.slice(0, at)}\n${insert}${source.slice(at)}`),
      /the find-key guard must never stop propagation or return/,
      insert,
    );
  // The guards beside this one read Meta and isWindows too: each anchor takes
  // the next line.
  const meta = "!e.metaKey &&\n      NATIVE_FIND_KEYS.has(";
  const windows = "isWindows &&\n      !e.metaKey &&";
  for (const [from, to, message, label] of [
    [
      '"mod+shift+g",',
      '"mod+shift+h",',
      diffLineRe("+", "mod+shift+h"),
      "changed key set",
    ],
    [
      windows,
      "!e.metaKey &&",
      /the guard is Windows only/,
      "no Windows check",
    ],
    [meta, "NATIVE_FIND_KEYS.has(", /the guard needs Meta up/, "no Meta check"],
    [
      meta,
      "(!e.metaKey || e.ctrlKey) &&\n      NATIVE_FIND_KEYS.has(",
      /the guard's condition is one conjunction/,
      "Ctrl bypasses Meta",
    ],
  ]) {
    const mutated = replaceOnce(source, from, to);
    assert.throws(() => pinFindKeyGuard(mutated), message, label);
  }
});

// ---------------------------------------------------------------- group 2
// The adopter roster: no file outside src/features/find/ and src/test/ takes
// anything but a type or the re-exported selector from use-find-scope.tsx
// (keyed on the module, by any name or normalized path; a specifier the scan
// can't read as an import fails closed; hookModuleImporters below) or calls
// either hook by its own name but the listed ones. Sources are read as masked
// TEXT (comments and strings blanked), so a mention in a comment neither
// counts nor hides a call or an import. How each listed file wires the
// hook's result is read from its JSX by scripts/find-in-page-wiring.test.mjs,
// which takes PANE_HOSTS and FILTER_INPUTS from this file.

const PANE_HOSTS = [
  "src/features/tags/TagDetailView.tsx",
  "src/features/pulls/RemotePrView.tsx",
  "src/features/issues/RemoteIssueView.tsx",
  "src/features/discussions/DiscussionView.tsx",
  "src/features/help/HelpScreen.tsx",
  "src/features/pulls/LocalPrView.tsx",
  "src/features/pulls/MergePrDialog.tsx",
  "src/features/tags/ReleaseNotesPane.tsx",
  "src/features/issues/LocalIssueView.tsx",
  "src/features/issues/JiraIssueView.tsx",
  "src/features/explore/ExploreDetail.tsx",
  "src/features/security-findings/FindingDetailView.tsx",
  "src/features/pulls/PrReviewPanel.tsx",
  "src/features/pulls/CommitComments.tsx",
  "src/features/projects/ProjectStatusStrip.tsx",
  "src/features/diff/DiffSurface.tsx",
  "src/features/diff/DiffViewer.tsx",
  "src/features/agent/conversation/Timeline.tsx",
  "src/features/files/FileTextPane.tsx",
];
const FILTER_INPUTS = [
  "src/features/conversations/ConversationListPanel.tsx",
  "src/features/tags/TagsPanel.tsx",
  "src/features/discussions/DiscussionsPanel.tsx",
  "src/features/security-findings/FindingsPanel.tsx",
  "src/features/agent/list/AgentSidebar.tsx",
  "src/features/history/HistoryPanel.tsx",
  "src/components/detail-rail.tsx",
  "src/features/repository/ChangesPanel.tsx",
  "src/features/help/GuideSearch.tsx",
];

// The scans below share one read of src/ per process and one scan per file:
// the mutation controls call them many times, and re-reading and re-masking
// the whole tree per call made this file take seconds per control.
let corpus = null;
/** Every source file under src/ as read from disk, read once. */
function srcCorpus() {
  corpus ??= new Map(srcEntries(REPO_ROOT));
  return corpus;
}
const scans = new Map();
/** A file's text read as code (`plain`) and with comments and string bodies
 *  blanked (`masked`); its module refs and literal strings are filled on first
 *  use. Kept only for the text on disk: an override is scanned afresh. */
function scanOf(rel, text) {
  const kept = scans.get(rel);
  if (kept?.text === text) return kept;
  const plain = readable(rel, text);
  const masked = maskNonCode(plain, rel.endsWith(".tsx"));
  const scan = { text, plain, masked, refs: null, strings: null };
  if (srcCorpus().get(rel) === text) scans.set(rel, scan);
  return scan;
}
const refsOf = (rel, scan) => {
  scan.refs ??= moduleRefs(rel, scan.plain, scan.masked);
  return scan.refs;
};
const stringsOf = (scan) => {
  scan.strings ??= literalStrings(scan.plain, scan.masked);
  return scan.strings;
};

/** Files outside the find module and the tests that call either hook;
 *  `overrides` swaps or adds a file's text (a control's mutation). */
function hookCallers(overrides = {}) {
  const outside = (rel) =>
    !rel.startsWith("src/features/find/") && !rel.startsWith("src/test/");
  const files = new Map([...srcCorpus()].filter(([rel]) => outside(rel)));
  assert.ok(files.size > 100, `scanned only ${files.size} files under src/`);
  for (const [rel, text] of Object.entries(overrides))
    if (outside(rel)) files.set(rel, text);
  const found = [];
  for (const [rel, text] of files)
    if (/\buseFind(?:Scope|FromFilter)\(/.test(scanOf(rel, text).masked))
      found.push(rel);
  return found.sort();
}

test("no file outside the roster calls either hook", () => {
  assert.deepEqual(hookCallers(), [...PANE_HOSTS, ...FILTER_INPUTS].sort());
});

// Every file under src/ that imports the Markdown component (under any local
// name, as a namespace, or through a re-export under another name) is a pane
// host, sits under one (a host reaches it through its static or lazy imports),
// or is a named non-adopter.
const UNDER_HOST = {
  "src/components/markdown-editor.tsx": "src/features/pulls/RemotePrView.tsx",
  "src/features/conversations/LocalComment.tsx":
    "src/features/pulls/LocalPrView.tsx",
  "src/features/diff/MarkdownPreview.tsx": "src/features/diff/DiffSurface.tsx",
  "src/features/conversations/Thread.tsx":
    "src/features/pulls/RemotePrView.tsx",
  "src/features/pulls/PendingReviewBar.tsx":
    "src/features/pulls/RemotePrView.tsx",
  "src/features/pulls/ReviewHistory.tsx":
    "src/features/pulls/PrReviewPanel.tsx",
  "src/features/pulls/ReviewThreads.tsx": "src/features/pulls/RemotePrView.tsx",
  "src/features/pulls/ThoughtsDisclosure.tsx":
    "src/features/pulls/PrReviewPanel.tsx",
  "src/features/agent/conversation/items/AgentNarration.tsx":
    "src/features/agent/conversation/Timeline.tsx",
  "src/features/agent/conversation/items/TextItem.tsx":
    "src/features/agent/conversation/Timeline.tsx",
};
const NON_ADOPTERS = {
  "src/features/actions/DebugJobDialog.tsx": "a dialog over a CI log",
  "src/features/automations/AutomationResultDialog.tsx":
    "a dialog showing one automation result",
  "src/features/projects/BoardCard.tsx": "a board card, not a reading pane",
  "src/features/projects/TableCell.tsx": "a table cell, not a reading pane",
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

/** One file's imports and re-exports, read from its masked code (`code`:
 *  comments and string bodies blanked, the quotes kept) with each specifier
 *  sliced from `plain` at the same offsets. Type-only forms are kept marked
 *  `typeOnly` (no binding, no graph edge), and a dynamic
 *  import whose path isn't one literal is reported, since it can't be followed. */
function moduleRefs(rel, plain, code) {
  const quoted = (at) => {
    const end = code.indexOf(code[at], at + 1);
    assert.ok(end > at, `${rel}: unclosed specifier at ${at}`);
    return { spec: plain.slice(at + 1, end), end };
  };
  const refs = [];
  for (const m of code.matchAll(MODULE_STATEMENT)) {
    const clause = clauseOf(m[2].trim());
    const { spec } = quoted(m.index + m[0].length);
    if (!clause) refs.push({ kind: m[1], spec, typeOnly: true, names: [] });
    else refs.push({ kind: m[1], spec, ...clause });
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
    const at = m.index + m[0].length;
    if (/\btypeof\s*$/.test(code.slice(0, m.index))) {
      if (/["'`]/.test(code[at]))
        refs.push({ kind: "import", spec: quoted(at).spec, typeOnly: true });
      continue;
    }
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
  const base = posix.normalize(
    spec.startsWith("@/")
      ? `src/${spec.slice(2)}`
      : join(dirname(rel), spec).split("\\").join("/"),
  );
  // A `.js` / `.jsx` specifier names its TypeScript source, as tsc and Vite
  // resolve it.
  const source = base.replace(/\.jsx?$/, "");
  const candidates = ["", ".tsx", ".ts", "/index.tsx", "/index.ts"].map(
    (ext) => base + ext,
  );
  if (source !== base) candidates.push(`${source}.tsx`, `${source}.ts`);
  return candidates.find((p) => files.has(p)) ?? null;
}

/** Files under src/ (outside the tests) that import an export `seeds` names
 *  (`{ file: [names] }`) under any local name, as a namespace, or through a
 *  re-export under another name; every file's resolved value imports; and the
 *  files holding a dynamic import that can't be followed. `overrides` swaps or
 *  adds a file's text. */
function importCensus(seeds, overrides = {}) {
  const files = new Map(srcCorpus());
  for (const [rel, text] of Object.entries(overrides)) files.set(rel, text);
  assert.ok(files.size > 100, `read only ${files.size} files under src/`);
  const parsed = new Map();
  const imports = new Map();
  const variableImports = new Set();
  for (const [rel, text] of files) {
    if (rel.startsWith("src/test/")) continue;
    const read = refsOf(rel, scanOf(rel, text));
    // Resolved per call against this call's file map, on copies: the scan is
    // shared, and an override can add the file a specifier names.
    const refs = read.refs
      .filter((ref) => !ref.typeOnly)
      .map((ref) => ({ ...ref, target: resolveSpec(files, rel, ref.spec) }));
    const info = { ...read, refs };
    parsed.set(rel, info);
    imports.set(
      rel,
      new Set(info.refs.map((ref) => ref.target).filter(Boolean)),
    );
    if (info.variableImport) variableImports.add(rel);
  }
  // Export names that stand for a seed, per module, to a fixpoint.
  const denotes = new Map(
    Object.entries(seeds).map(([file, names]) => [file, new Set(names)]),
  );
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
  return { importers: [...importers].sort(), imports, variableImports };
}

/** Files under src/ (outside the Markdown component, the find module and the
 *  tests) that import the Markdown component, with importCensus's graph. */
function markdownCensus(overrides = {}) {
  const { importers, imports, variableImports } = importCensus(
    { [MARKDOWN_FILE]: ["Markdown"] },
    overrides,
  );
  const renderers = importers.filter(
    (rel) =>
      !rel.startsWith("src/features/find/") &&
      !rel.startsWith("src/components/markdown/"),
  );
  return { renderers, imports, variableImports };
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
  assert.equal(census.renderers.length, 28, census.renderers.join("\n"));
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

// The searchable text boxes: the files whose `<MarkdownEditor>` opts in, and
// every importer of SearchableTextarea.tsx with the names it takes. The other
// editors render a bare textarea, and a box find can search needs a find scope
// around it. Out of reach: `searchable` handed over in a spread, or on an
// aliased or wrapped MarkdownEditor.
const SEARCHABLE_FILE = "src/features/find/SearchableTextarea.tsx";
const SEARCHABLE_EDITORS = [
  "src/features/tags/CreateReleaseDialog.tsx",
  "src/features/tags/TagDetailView.tsx",
];
const SEARCHABLE_IMPORTS = {
  "src/components/markdown-editor.tsx": ["SearchableTextarea"],
  "src/features/pulls/MergePrDialog.tsx": [
    "SearchableTextarea",
    "landOnTextareaMatch",
  ],
  "src/features/tags/ReleaseNotesPane.tsx": ["landOnTextareaMatch"],
};

/** Fails unless the two lists above are exactly what `src/` holds outside the
 *  tests; `overrides` swaps or adds a file's text. */
function pinSearchable(overrides = {}) {
  const files = new Map(srcCorpus());
  for (const [rel, text] of Object.entries(overrides)) files.set(rel, text);
  assert.ok(files.size > 100, `read only ${files.size} files under src/`);
  const editors = [];
  const importers = {};
  let tags = 0;
  for (const [rel, text] of files) {
    if (rel.startsWith("src/test/")) continue;
    const scan = scanOf(rel, text);
    for (const m of scan.masked.matchAll(/<MarkdownEditor(?![\w$.])/g)) {
      tags++;
      const end = tagEnd(scan.masked, m.index);
      assert.ok(end > 0, `${rel}: a <MarkdownEditor tag never ends`);
      if (/\ssearchable(?![\w$-])/.test(scan.masked.slice(m.index, end)))
        editors.push(rel);
    }
    const names = refsOf(rel, scan)
      .refs.filter(
        (ref) =>
          !ref.typeOnly &&
          resolveSpec(files, rel, ref.spec) === SEARCHABLE_FILE,
      )
      .flatMap((ref) =>
        ref.names.length > 0 ? ref.names.map((b) => b.imported) : ["*"],
      );
    if (names.length > 0) importers[rel] = names.sort();
  }
  assert.ok(tags > SEARCHABLE_EDITORS.length, `saw only ${tags} editors`);
  assert.deepEqual(editors.sort(), SEARCHABLE_EDITORS, "searchable editors");
  assert.deepEqual(
    importers,
    SEARCHABLE_IMPORTS,
    "SearchableTextarea importers",
  );
}

test("only the release dialogs' editors are searchable, and only listed files draw a searchable box", () => {
  pinSearchable();
});

test("control: a stray or a dropped searchable caller fails", () => {
  const stray = "src/features/zz-stray/Stray.tsx";
  const editor = (attr) =>
    `import { MarkdownEditor } from "@/components/markdown-editor";\nexport const S = () => <MarkdownEditor value="" onChange={noop} ${attr} />;\n`;
  assert.doesNotThrow(() => pinSearchable({ [stray]: editor("fill") }));
  for (const attr of ["searchable", "searchable={on}"])
    assert.throws(
      () => pinSearchable({ [stray]: editor(attr) }),
      /searchable editors/,
      attr,
    );
  const composer = "src/features/conversations/CommentComposer.tsx";
  const opted = replaceOnce(
    readSource(composer),
    "<MarkdownEditor\n",
    "<MarkdownEditor\n searchable\n",
  );
  assert.throws(
    () => pinSearchable({ [composer]: opted }),
    /searchable editors/,
  );
  for (const file of SEARCHABLE_EDITORS) {
    const text = lf(readSource(file));
    const [line] = text.match(/\n +searchable\n/) ?? [];
    assert.ok(line, `${file}: no searchable line to drop`);
    const dropped = replaceOnce(text, line, "\n");
    assert.throws(
      () => pinSearchable({ [file]: dropped }),
      /searchable editors/,
      file,
    );
  }
  for (const text of [
    'import { SearchableTextarea as Box } from "@/features/find/SearchableTextarea";\n',
    'import * as Find from "../find/SearchableTextarea";\n',
    'const load = () => import("@/features/find/SearchableTextarea");\n',
  ])
    assert.throws(
      () => pinSearchable({ [stray]: text }),
      /SearchableTextarea importers/,
      text,
    );
  for (const file of Object.keys(SEARCHABLE_IMPORTS)) {
    const dropped = replaceOnce(
      readSource(file),
      '"@/features/find/SearchableTextarea"',
      '"@/features/find/find-dom"',
    );
    assert.throws(
      () => pinSearchable({ [file]: dropped }),
      /SearchableTextarea importers/,
      file,
    );
  }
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
    assert.throws(
      () => assert.deepEqual(callers, roster),
      diffLineRe("-", file),
      file,
    );
  }
});

const HOOK_FILE = "src/features/find/use-find-scope.tsx";
/** What a file outside the roster may import from HOOK_FILE: its types and
 *  the selector it re-exports, never a hook. */
const HOOK_MODULE_ALLOWED = new Set([
  "FindScope",
  "FindScopeOptions",
  "FindSource",
  "FIND_PROSE_SELECTOR",
]);
/** Which roster each hook's users belong to. */
const HOOK_ROSTERS = [
  ["useFindScope", "PANE_HOSTS", PANE_HOSTS],
  ["useFindFromFilter", "FILTER_INPUTS", FILTER_INPUTS],
];
const HOOK_BLIND_SPOTS =
  'a namespace, star or dynamic import, or any imported name but a hook or an allowed export, counts as both hooks; blind spots: a dynamic import whose path isn\'t one literal, a specifier built at run time, a hook re-exported under another name by a rostered file, a module specifier written with a JavaScript escape, a .mts or .cts source file, an inline type reference import("...").Name in a type position, which reads as a runtime import and so counts as both hooks (write import type instead), and a value-level typeof import("..."), which reads as type-only and is never rostered';

/** Keyed on the MODULE, per hook: every file under src/ but HOOK_FILE and the
 *  tests (the find module's own files included, so a barrel there counts)
 *  that calls a hook by its own name, or imports or re-exports a hook from
 *  HOOK_FILE (paths normalized) under any name; a namespace, star, dynamic or
 *  unknown import counts for both hooks. A file naming HOOK_FILE in a string
 *  literal the scan doesn't read as an import (a quoted export name, say)
 *  fails closed. `overrides` swaps or adds a file's text. */
function hookModuleImporters(overrides = {}) {
  const files = new Map(srcCorpus());
  for (const [rel, text] of Object.entries(overrides)) files.set(rel, text);
  assert.ok(files.size > 100, `read only ${files.size} files under src/`);
  const users = Object.fromEntries(HOOK_ROSTERS.map(([h]) => [h, new Set()]));
  const unreadable = [];
  for (const [rel, text] of files) {
    if (rel.startsWith("src/test/") || rel === HOOK_FILE) continue;
    const scan = scanOf(rel, text);
    for (const [hook] of HOOK_ROSTERS)
      if (new RegExp(`\\b${hook}\\(`).test(scan.masked)) users[hook].add(rel);
    const named = stringsOf(scan).filter(
      (s) => resolveSpec(files, rel, s) === HOOK_FILE,
    ).length;
    if (named === 0) continue;
    const refs = refsOf(rel, scan).refs.filter(
      (r) => resolveSpec(files, rel, r.spec) === HOOK_FILE,
    );
    if (refs.length !== named) {
      unreadable.push(rel);
      continue;
    }
    for (const r of refs) {
      if (r.typeOnly) continue;
      const opaque = r.dynamic || r.namespace || r.star || !r.names.length;
      for (const [hook] of HOOK_ROSTERS)
        if (
          opaque ||
          r.names.some(
            (b) =>
              b.imported === hook ||
              (!HOOK_MODULE_ALLOWED.has(b.imported) &&
                !HOOK_ROSTERS.some(([h]) => h === b.imported)),
          )
        )
          users[hook].add(rel);
    }
  }
  return {
    users: Object.fromEntries(
      Object.entries(users).map(([h, set]) => [h, [...set].sort()]),
    ),
    unreadable: unreadable.sort(),
  };
}

function pinHookModule({ users, unreadable }) {
  assert.deepEqual(
    unreadable,
    [],
    `names use-find-scope where the scan reads no import (${HOOK_BLIND_SPOTS})`,
  );
  const problems = [];
  for (const [hook, name, roster] of HOOK_ROSTERS) {
    const got = users[hook];
    const extra = got.filter((f) => !roster.includes(f));
    const missing = roster.filter((f) => !got.includes(f));
    if (extra.length || missing.length)
      problems.push(
        `${hook}: not rostered in ${name}: [${extra.join(", ")}]; in ${name}, uses none: [${missing.join(", ")}]`,
      );
  }
  assert.ok(
    problems.length === 0,
    `${problems.join("; ")} (${HOOK_BLIND_SPOTS})`,
  );
}

/** The roster failure naming `file` as a user missing from `roster` (either
 *  roster when omitted). */
const unrostered = (file, roster = "[A-Z_]+") =>
  new RegExp(`not rostered in ${roster}: \\[[^\\]]*${RegExp.escape(file)}`);
/** The roster failure naming `file` as listed in `roster` but using no hook. */
const usesNone = (file, roster) =>
  new RegExp(`in ${roster}, uses none: \\[[^\\]]*${RegExp.escape(file)}`);

const isUser = (census, file) =>
  Object.values(census.users).some((list) => list.includes(file));

test("every file using either hook is in that hook's roster, by any name or path", () => {
  pinHookModule(hookModuleImporters());
});

const HOOK_SPEC = '"@/features/find/use-find-scope"';

test("control: each spelling of a hook import outside the roster fails", () => {
  const adopting = {
    [`${STRAY_DIR}/Alias.tsx`]: `import { useFindScope as useScopeX } from ${HOOK_SPEC};\nexport const A = () => useScopeX({ scopeKey: "a", available: true });\n`,
    [`${STRAY_DIR}/Ns.tsx`]: `import * as F from ${HOOK_SPEC};\nexport const N = () => F.useFindFromFilter();\n`,
    [`${STRAY_DIR}/index.ts`]: `export { useFindFromFilter as useKeys } from ${HOOK_SPEC};\n`,
    [`${STRAY_DIR}/Star.ts`]: `export * from ${HOOK_SPEC};\n`,
    [`${STRAY_DIR}/Dotted.tsx`]:
      'import { useFindScope } from "@/features/find/./use-find-scope";\n',
    [`${STRAY_DIR}/Up.tsx`]:
      'import { useFindScope } from "../find/../find/use-find-scope.js";\n',
    [`${STRAY_DIR}/Lazy.tsx`]: `export const L = () => import(${HOOK_SPEC});\n`,
  };
  for (const [file, text] of Object.entries(adopting)) {
    const census = hookModuleImporters({ [file]: text });
    assert.deepEqual(census.unreadable, [], file);
    assert.ok(isUser(census, file), file);
    assert.throws(
      () => pinHookModule(census),
      unrostered(file),
      `${file} passed the roster`,
    );
  }
  // A quoted export name isn't read as an import: the file fails closed.
  const quoted = `${STRAY_DIR}/Quoted.tsx`;
  const census = hookModuleImporters({
    [quoted]: `import { "useFindScope" as x } from ${HOOK_SPEC};\n`,
  });
  assert.deepEqual(census.unreadable, [quoted]);
  assert.throws(() => pinHookModule(census), /where the scan reads no import/);
});

test("control: a barrel inside the find module, used under an alias, fails", () => {
  const barrel = "src/features/find/index.ts";
  const census = hookModuleImporters({
    [barrel]: 'export { useFindScope } from "./use-find-scope";\n',
    [`${STRAY_DIR}/ViaFindBarrel.tsx`]:
      'import { useFindScope as useX } from "@/features/find";\nexport const V = () => useX({ scopeKey: "v", available: true });\n',
  });
  assert.throws(() => pinHookModule(census), unrostered(barrel, "PANE_HOSTS"));
});

test("control: a filter input that starts using the pane hook fails", () => {
  const file = "src/features/tags/TagsPanel.tsx";
  assert.ok(FILTER_INPUTS.includes(file) && !PANE_HOSTS.includes(file));
  const gained = `${readSource(file)}\nimport { useFindScope as useExtra } from ${HOOK_SPEC};\nexport const Extra = () => useExtra({ scopeKey: "x", available: true });\n`;
  assert.throws(
    () => pinHookModule(hookModuleImporters({ [file]: gained })),
    unrostered(file, "PANE_HOSTS"),
  );
});

test("control: a type-only or allow-listed import passes, a hook imported as a value fails", () => {
  const file = `${STRAY_DIR}/Types.tsx`;
  const typeOnly = `import type { useFindScope } from ${HOOK_SPEC};\nimport { type useFindFromFilter as f, type FindScope } from ${HOOK_SPEC};\nexport type T = typeof import(${HOOK_SPEC});\n`;
  assert.doesNotThrow(() =>
    pinHookModule(hookModuleImporters({ [file]: typeOnly })),
  );
  const allowed = `import { FindScope, FIND_PROSE_SELECTOR } from ${HOOK_SPEC};\n`;
  assert.doesNotThrow(() =>
    pinHookModule(hookModuleImporters({ [file]: allowed })),
  );
  // The same names without `type` are value imports of the hooks.
  const valued = typeOnly
    .replace("import type {", "import {")
    .replace("type useFindFromFilter", "useFindFromFilter");
  assert.throws(
    () => pinHookModule(hookModuleImporters({ [file]: valued })),
    unrostered(file, "PANE_HOSTS"),
  );
});

test("control: the call scan reads a new file, though it misses an aliased call", () => {
  const direct = `${STRAY_DIR}/Direct.tsx`;
  const alias = `${STRAY_DIR}/Alias.tsx`;
  const callers = hookCallers({
    [direct]: `export const D = () => useFindScope({ scopeKey: "d", available: true });\n`,
    [alias]: `import { useFindScope as useScopeX } from ${HOOK_SPEC};\nexport const A = () => useScopeX({ scopeKey: "a", available: true });\n`,
  });
  assert.ok(callers.includes(direct), "the call scan never read the new file");
  assert.ok(!callers.includes(alias), "the alias was seen by its call");
});

test("control: a rostered file that stops using its hook fails the roster", () => {
  for (const [file, hook, name] of [
    ["src/features/diff/DiffViewer.tsx", "useFindScope", "PANE_HOSTS"],
    [FILTER_INPUTS[0], "useFindFromFilter", "FILTER_INPUTS"],
  ]) {
    const mutated = replaceOnce(
      lf(readSource(file)).split(hook).join("useOtherHook"),
      '"@/features/find/use-find-scope"',
      '"@/features/find/use-other-scope"',
    );
    assert.throws(
      () => pinHookModule(hookModuleImporters({ [file]: mutated })),
      usesNone(file, name),
      file,
    );
  }
});
