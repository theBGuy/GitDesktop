// Pins hunk-scoped highlighting (src/features/diff/gap-isolation.ts): a
// hunk-reconstructed buffer is tokenized per non-blank run, and the
// placeholder-skipping processAST keeps the syntax entries proportional to
// the hunk content rather than the padded buffer's length. Also pins how a line
// the diff cut short is colored (line-rests.ts): with its head and rest, as in the
// whole text, and how deep a tokenizer's tree may nest.
//
// The imports reach straight into `src/` under Node's type stripping. The
// static imports need no package, so the installless `guards` job runs the
// pure-logic suites; the vendor-parity and end-to-end suites load
// @git-diff-view/core and Shiki dynamically and skip only when one of those
// PACKAGES is unresolved. GD_EXPECT_DEPS turns that skip into a failure on an
// installed, enforced run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

import {
  DIFF_MAX_LINE_CHARS,
  shortenLongLines,
} from "../src/features/diff/cap-diff.ts";
import {
  gapIsolatedAst,
  HUNK_SCOPED_MAX_LINES,
  hunkScopedProcessAST,
  limitNesting,
  MAX_NESTING,
  mergeSegments,
} from "../src/features/diff/gap-isolation.ts";
import { withLineRests } from "../src/features/diff/line-rests.ts";

const DEP_PACKAGES =
  /Cannot find package '(@git-diff-view\/(core|lowlight)|lowlight|highlight\.js|@shikijs\/[\w-]+)'/;

let core;
let hljsGap;
let shiki;
let skip = false;
// Settled, not raced: EVERY failure must be a missing dep package, so a broken
// src module can't hide behind an absent package's earlier rejection.
const loads = await Promise.allSettled([
  import("@git-diff-view/core"),
  import("../src/features/diff/hljs-gap-isolation.ts"),
  import("../src/features/diff/shiki-highlighter.ts"),
]);
const failures = loads.filter((l) => l.status === "rejected");
if (failures.length === 0) {
  [core, hljsGap, shiki] = loads.map((l) => l.value);
} else {
  for (const { reason } of failures) {
    if (
      process.env.GD_EXPECT_DEPS ||
      reason?.code !== "ERR_MODULE_NOT_FOUND" ||
      !DEP_PACKAGES.test(String(reason?.message))
    )
      throw reason;
  }
  skip =
    "@git-diff-view/core / Shiki are not installed — the guards job runs " +
    "with no install step; an installed run with GD_EXPECT_DEPS enforces this";
}

/**
 * A Shiki-shaped stand-in tokenizer: one span per non-empty line, a bare "\n"
 * text node between lines. Records every segment it is handed, so a test can
 * assert how much text was actually tokenized.
 */
function fakeTokenizer() {
  const segments = [];
  const tokenize = (segment) => {
    segments.push(segment);
    const lines = segment.split("\n");
    const children = [];
    lines.forEach((line, i) => {
      if (line !== "") {
        children.push({
          type: "element",
          tagName: "span",
          properties: { className: ["tok"] },
          children: [{ type: "text", value: line }],
        });
      }
      if (i < lines.length - 1) children.push({ type: "text", value: "\n" });
    });
    return { type: "root", children };
  };
  return { tokenize, segments };
}

/** A padded buffer of `total` lines with `content` (1-based line -> text). */
function paddedBuffer(total, content) {
  const lines = new Array(total).fill("");
  for (const [lineNumber, text] of Object.entries(content)) {
    lines[Number(lineNumber) - 1] = text;
  }
  return { raw: lines.join("\n"), lines };
}

/** `count` content lines starting at 1-based `from`. */
function run(from, count, prefix = "line") {
  const content = {};
  for (let i = 0; i < count; i++) content[from + i] = `${prefix}${from + i};`;
  return content;
}

/** What the core's rawFile holds for a 1-based line: text plus its "\n". */
function rawLine(lines, lineNumber) {
  const text = lines[lineNumber - 1];
  return lineNumber < lines.length ? `${text}\n` : text;
}

/** Every entry's value matches the core's raw line (its dev-mode check). */
function assertEntriesMatchRaw(syntax, lines) {
  for (const entry of Object.values(syntax)) {
    assert.equal(entry.value, rawLine(lines, entry.lineNumber));
    assert.equal(entry.valueLength, entry.value.length);
  }
}

test("sparse buffer: entries track the 30 hunk lines, not 20,000", () => {
  const { raw, lines } = paddedBuffer(20_000, run(10_001, 30));
  const { tokenize, segments } = fakeTokenizer();
  const ast = gapIsolatedAst(raw, tokenize);

  assert.equal(segments.length, 1, "one contiguous run, one tokenize");
  assert.equal(segments[0].split("\n").length, 30);

  const { syntaxFileObject, syntaxFileLineNumber } = hunkScopedProcessAST(ast);
  const keys = Object.keys(syntaxFileObject).map(Number);
  // The 30 content lines plus at most one boundary entry per placeholder run
  // (the run's first "\n" and the empty start of the line after it).
  assert.ok(keys.length <= 30 + 2, `entries: ${keys.length}`);
  for (let n = 10_001; n <= 10_030; n++) {
    assert.ok(syntaxFileObject[n], `line ${n} has an entry`);
    assert.ok(
      syntaxFileObject[n].nodeList.some(
        (item) => item.wrapper?.properties?.className?.[0] === "tok",
      ),
      `line ${n} keeps its token span`,
    );
  }
  assert.equal(syntaxFileLineNumber, 20_000, "line count matches the buffer");
  assertEntriesMatchRaw(syntaxFileObject, lines);
});

test("a genuine blank line inside a hunk splits the run; both halves tokenize", () => {
  const content = { ...run(10_001, 10), ...run(10_012, 9) };
  const { raw, lines } = paddedBuffer(20_000, content);
  const { tokenize, segments } = fakeTokenizer();
  const ast = gapIsolatedAst(raw, tokenize);
  assert.equal(segments.length, 2);

  const { syntaxFileObject, syntaxFileLineNumber } = hunkScopedProcessAST(ast);
  for (const n of [10_001, 10_010, 10_012, 10_020]) {
    assert.ok(syntaxFileObject[n], `line ${n} tokenized`);
  }
  assert.equal(syntaxFileObject[10_011], undefined, "blank line renders plain");
  assert.equal(syntaxFileLineNumber, 20_000);
  assertEntriesMatchRaw(syntaxFileObject, lines);
});

test("empty buffer: no entries, one line", () => {
  const { tokenize } = fakeTokenizer();
  const ast = gapIsolatedAst("", tokenize);
  const { syntaxFileObject, syntaxFileLineNumber } = hunkScopedProcessAST(ast);
  assert.deepEqual(syntaxFileObject, {});
  assert.equal(syntaxFileLineNumber, 1);
  assert.deepEqual(hunkScopedProcessAST({ type: "root", children: [] }), {
    syntaxFileObject: {},
    syntaxFileLineNumber: 1,
  });
});

test("content on line 1 (no leading gap) keeps its first entries", () => {
  const content = { ...run(1, 5), ...run(106, 3) };
  const { raw, lines } = paddedBuffer(120, content);
  const { tokenize, segments } = fakeTokenizer();
  const ast = gapIsolatedAst(raw, tokenize);
  assert.equal(segments.length, 2, "holey buffer, two runs");

  const { syntaxFileObject, syntaxFileLineNumber } = hunkScopedProcessAST(ast);
  for (const n of [1, 2, 3, 4, 5, 106, 107, 108]) {
    assert.ok(syntaxFileObject[n], `line ${n} has an entry`);
  }
  assert.equal(syntaxFileObject[1].nodeList[0].node.startIndex, 0);
  assert.equal(syntaxFileObject[50], undefined, "placeholder skipped");
  assert.equal(syntaxFileLineNumber, 120);
  assertEntriesMatchRaw(syntaxFileObject, lines);
});

test("below-cap buffers: gap isolation unchanged, every line still indexed", () => {
  // A dense file is not holey: one whole-buffer tokenize, exactly as before.
  const dense = paddedBuffer(40, { ...run(1, 10), ...run(12, 20) });
  const a = fakeTokenizer();
  const b = fakeTokenizer();
  assert.deepEqual(
    gapIsolatedAst(dense.raw, a.tokenize),
    b.tokenize(dense.raw),
  );
  assert.equal(a.segments.length, 1);
  // Single-"\n" separators (Shiki's shape, genuine blank lines included) keep
  // an entry per line, so a non-holey buffer is indexed line for line.
  const { syntaxFileObject, syntaxFileLineNumber } = hunkScopedProcessAST(
    gapIsolatedAst(dense.raw, fakeTokenizer().tokenize),
  );
  assert.equal(Object.keys(syntaxFileObject).length, 40);
  assert.equal(syntaxFileLineNumber, 40);
  assertEntriesMatchRaw(syntaxFileObject, dense.lines);

  // A small holey buffer still segments through mergeSegments.
  const holey = paddedBuffer(200, run(100, 10));
  const viaGap = gapIsolatedAst(holey.raw, fakeTokenizer().tokenize);
  const viaMerge = mergeSegments(
    holey.raw,
    holey.lines,
    fakeTokenizer().tokenize,
  );
  assert.deepEqual(viaGap, viaMerge);
});

test("the per-object cap is unbounded", () => {
  assert.equal(HUNK_SCOPED_MAX_LINES > 1e12, true);
});

/** A processAST result reduced to comparable plain data. */
function summarize(syntax) {
  return Object.fromEntries(
    Object.entries(syntax).map(([k, entry]) => [
      k,
      {
        value: entry.value,
        lineNumber: entry.lineNumber,
        valueLength: entry.valueLength,
        nodes: entry.nodeList.map(({ node, wrapper }) => ({
          value: node.value,
          startIndex: node.startIndex,
          endIndex: node.endIndex,
          className: wrapper?.properties?.className?.join(" "),
        })),
      },
    ]),
  );
}

test("vendor parity: identical to core processAST except skipped blank lines", {
  skip,
}, () => {
  const engine = core.highlighter.getHighlighterEngine();
  // Real highlight.js output: multi-line comment and string nodes, nesting.
  const source = [
    "/** doc",
    " * more",
    " */",
    "export function f(a: number): string {",
    "  const s = `x${a}",
    "y`;",
    "  return s; // tail",
    "}",
  ].join("\n");
  const ast = engine.highlight("typescript", source);
  const vendor = core.processAST(structuredClone(ast));
  const ours = hunkScopedProcessAST(structuredClone(ast));
  assert.deepEqual(
    summarize(ours.syntaxFileObject),
    summarize(vendor.syntaxFileObject),
  );
  assert.equal(ours.syntaxFileLineNumber, vendor.syntaxFileLineNumber);

  // Holey: ours keeps every vendor entry that carries content, verbatim.
  const { raw } = paddedBuffer(400, run(200, 5, "const v"));
  const holeyAst = gapIsolatedAst(raw, (seg) =>
    engine.highlight("typescript", seg),
  );
  const v = summarize(
    core.processAST(structuredClone(holeyAst)).syntaxFileObject,
  );
  const o = summarize(
    hunkScopedProcessAST(structuredClone(holeyAst)).syntaxFileObject,
  );
  for (let n = 200; n <= 204; n++) assert.deepEqual(o[n], v[n]);
  for (const [k, entry] of Object.entries(v)) {
    if (!(k in o))
      assert.equal(entry.value, "\n", `only blank lines skipped (${k})`);
  }
  assert.ok(Object.keys(o).length < Object.keys(v).length / 10);
});

/** A unified diff whose single hunk sits at `start` (new side gains a line). */
function deepHunk(path, start, eol = "") {
  const content = [
    " const a = 1;",
    '-let b = "x";',
    '+let b = "y";',
    "+// added",
    " function f() {}",
  ].map((line) => line + eol);
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${start},3 +${start},4 @@`,
    ...content,
    "",
  ].join("\n");
}

function diffFileFor(path, lang, start, eol = "") {
  const file = core.DiffFile.createInstance({
    oldFile: { fileName: path, fileLang: lang, content: null },
    newFile: { fileName: path, fileLang: lang, content: null },
    hunks: [deepHunk(path, start, eol)],
  });
  file.initRaw();
  return file;
}

test("past the singleton cap, hljs hunks keep their colors", { skip }, () => {
  core.highlighter.setMaxLineToIgnoreSyntax(15_000);
  const start = 30_001;

  // Control: the capped singleton skips the deep hunk outright.
  const control = diffFileFor("big.ts", "typescript", start);
  control.initSyntax();
  assert.equal(control.getNewSyntaxLine(start + 1), undefined);

  const file = diffFileFor("big.ts", "typescript", start);
  file.initSyntax({ registerHighlighter: hljsGap.hunkScopedHljsHighlighter });
  const line = file.getNewSyntaxLine(start + 1);
  assert.ok(line, "deep hunk line has syntax");
  assert.ok(
    line.nodeList.some((n) =>
      n.wrapper?.properties?.className?.includes("hljs-keyword"),
    ),
  );
  const entries = Object.keys(file.getBundle().newFileSyntaxLines).length;
  assert.ok(entries <= 4 + 2, `entries ∝ hunk: ${entries}`);
});

test("past the cap, an unregistered hljs language renders plain and bounded", {
  skip,
}, () => {
  const start = 30_001;
  const file = diffFileFor("big.gdx", "gd-not-a-language", start);
  file.initSyntax({ registerHighlighter: hljsGap.hunkScopedHljsHighlighter });
  const line = file.getNewSyntaxLine(start + 1);
  assert.ok(line, "deep hunk line is indexed");
  assert.ok(
    line.nodeList.every((n) => n.wrapper === undefined),
    "no tokens",
  );
  const syntax = file.getBundle().newFileSyntaxLines;
  assert.ok(Object.keys(syntax).length <= 4 + 2);
  // The core's dev check compares these; a bare empty root reports 1.
  const result = file._getFullBundle().newFileResult;
  assert.equal(result.syntaxLength, result.rawLength);
});

test("past the singleton cap, Shiki hunks keep their colors", {
  skip,
}, async () => {
  assert.equal(await shiki.ensureBuiltinShikiLang("tsx"), true);
  const start = 30_001;
  const file = diffFileFor("big.tsx", "tsx", start);
  file.initSyntax({ registerHighlighter: shiki.shikiDiffHighlighter() });
  const line = file.getNewSyntaxLine(start + 1);
  assert.ok(line, "deep hunk line has syntax");
  assert.ok(
    line.nodeList.some((n) =>
      String(n.wrapper?.properties?.style).includes("var(--gd-syn-keyword)"),
    ),
  );
  const entries = Object.keys(file.getBundle().newFileSyntaxLines).length;
  assert.ok(entries <= 4 + 2, `entries ∝ hunk: ${entries}`);
});

// CRLF content lines keep their "\r" in the padded buffer while Shiki strips it
// from each line break; a tree that dropped it would fail mergeSegments' length
// check and fall back to tokenizing the whole buffer (one entry per line).
test("CRLF hunks stay hunk-scoped on the Shiki path", { skip }, async () => {
  assert.equal(await shiki.ensureBuiltinShikiLang("tsx"), true);
  // New side: 4 hunk lines, plus line 1 (the leading run's first "\n") and the
  // empty final line — 6 entries, against one per buffer line on the fallback.
  for (const start of [30_001, 101]) {
    const file = diffFileFor("big.tsx", "tsx", start, "\r");
    file.initSyntax({ registerHighlighter: shiki.shikiDiffHighlighter() });
    const line = file.getNewSyntaxLine(start + 1);
    assert.ok(line, `line ${start + 1} has syntax`);
    assert.ok(
      line.nodeList.some((n) =>
        String(n.wrapper?.properties?.style).includes("var(--gd-syn-keyword)"),
      ),
    );
    assert.equal(line.value, 'let b = "y";\r\n');
    const syntax = file.getBundle().newFileSyntaxLines;
    const entries = Object.keys(syntax).length;
    assert.ok(entries <= 4 + 2, `start ${start}: entries ∝ hunk: ${entries}`);
    const { rawFile } = file._getFullBundle().newFileResult;
    for (const entry of Object.values(syntax)) {
      assert.equal(entry.value, rawFile[entry.lineNumber]);
    }
  }
});

// --- Lines the diff cut short -----------------------------------------------

const flatten = (node) =>
  node.type === "text" ? node.value : node.children.map(flatten).join("");

/** Each line's tokens as [the classes or styles around it, its text]. */
function tokensByLine(ast) {
  const lines = [[]];
  const walk = (nodes, path) => {
    for (const node of nodes) {
      if (node.type !== "text") {
        const { className, style } = node.properties;
        walk(node.children, [...path, className?.join(" ") ?? style]);
        continue;
      }
      node.value.split("\n").forEach((part, i) => {
        if (i > 0) lines.push([]);
        if (part !== "") lines.at(-1).push([path, part]);
      });
    }
  };
  walk(ast.children, []);
  return lines;
}

/** `length` characters of a line's tokens, from character `from` on. */
function partOf(tokens, from, length) {
  const part = [];
  let at = 0;
  for (const [path, text] of tokens) {
    const value = text.slice(
      Math.max(0, from - at),
      Math.max(0, from + length - at),
    );
    if (value !== "") part.push([path, value]);
    at += text.length;
  }
  return part;
}

/** What the app draws of a new file of `lines`, and the lines it cut. */
function drawn(lines) {
  const patch = lines.map((line) => `+${line}`).join("\n");
  const { text, cutLines } = shortenLongLines(patch, DIFF_MAX_LINE_CHARS);
  const shown = text.split("\n").map((line) => line.slice(1));
  return { raw: shown.join("\n"), shown, cutLines };
}

const fileOf = (newText, oldText = "") => ({
  _oldFileContent: oldText,
  _newFileContent: newText,
});

/** Every line, a cut one as far as it is drawn, has the colors `engine` gives it
 *  in the whole text. */
function assertAsWhole(engine, lang, lines, context) {
  const { raw, shown, cutLines } = drawn(lines);
  assert.ok(
    cutLines.some(({ rest }) => rest !== ""),
    `${context}: a cut line`,
  );
  const ast = withLineRests(engine, fileOf(raw), cutLines).getAST(
    raw,
    "x",
    lang,
  );
  assert.ok(flatten(ast) === raw, `${context}: the drawn text`);
  const got = tokensByLine(ast);
  tokensByLine(engine.getAST(lines.join("\n"), "x", lang)).forEach((whole, i) =>
    assert.ok(
      isDeepStrictEqual(got[i], partOf(whole, 0, shown[i].length)),
      `${context}: line ${i}`,
    ),
  );
  return got;
}

const DATA = "QUJD".repeat(1500);
const WORDS = "lorem ipsum ".repeat(500);
const NAME = "a".repeat(5000);
const TICK = "`";
const BACKSLASH = String.fromCharCode(92);
const CONSTRUCTS = [
  ["json", ["{", `  "image": "${DATA}",`, '  "after": "b",', '  "n": 1', "}"]],
  ["javascript", ["const a = 1;", `const i = "${DATA}";`, 'const b = "x";']],
  // Two lines in a row that each close what the one before left open.
  [
    "javascript",
    [
      "/* one",
      `*/ let ${NAME};`,
      `const t = ${TICK}two`,
      `end${TICK}; let ${NAME};`,
      "const z = 1;",
    ],
  ],
  ["javascript", ["let a = 1;", `/* ${WORDS}`, "still */ let b = 2;", "f(1);"]],
  ["javascript", ["let a = 1;", `const t = ${TICK}${WORDS}`, `more${TICK};`]],
  ["javascript", ["/* a", WORDS, WORDS, "b */", "const z = 1;"]],
  ["javascript", ["/* a", `${WORDS} */ let q = 1;`, "const z = 1;"]],
  [
    "javascript",
    [
      "let a = 1;",
      `function f(x){return x?${TICK}a$`.concat(`{x}${TICK}:'b'}`).repeat(200),
      "const z = 1;",
    ],
  ],
  // A closing line that is the last of its run.
  ["javascript", ["/* a", `*/ let ${NAME};`, "", "const z = 1;"]],
  ["javascript", ["/* a", `*/ let ${NAME};`]],
  [
    "yaml",
    [
      "data:",
      "  c: |",
      '    name: "app"',
      `    cert: "${DATA}"`,
      "    port: 8080",
      "kind: X",
    ],
  ],
  ["yaml", ["data:", "  c: |", `    ${DATA}`, '    kind: "x" # no', "b: 1"]],
  ["yaml", ["a: 1", `img: "${DATA}"`, "b: 2"]],
  ["markdown", ["---", "title: Hello", `image: ${NAME}`, "n: 1", "---", "# T"]],
  // The script's language is detected from all of it, the cut line included.
  [
    "xml",
    [
      "<script>",
      `function f() { return null; } // ${NAME}`,
      "f();",
      "</script>",
      "<p>x</p>",
    ],
  ],
  [
    "xml",
    [
      "<script>",
      "const a = true;",
      `const i = "${DATA}";`,
      "function f() { return null; }",
      "</script>",
    ],
  ],
  [
    "xml",
    [
      "<script>",
      "const a = true; function r() { return null; }",
      `</script><p>${NAME}</p>`,
      "<div>ok</div>",
    ],
  ],
  ["xml", ["<a", `  src="${DATA}"`, '  b="c">', "<d/>"]],
  [
    "css",
    ["a { color: red }", `b { background: url("${DATA}") }`, "c { top: 0 }"],
  ],
  [
    "less",
    ["@b: red;", "a {", `  background: url(${DATA});`, "  color: @b;", "}"],
  ],
  [
    "dockerfile",
    ["FROM a", `RUN echo ${DATA} ${BACKSLASH}`, "  && ls", "COPY . ."],
  ],
  ["cpp", [`#define A "${DATA}" ${BACKSLASH}`, "  + 1", "int a = 1;"]],
  ["python", ["a = 1", `img = "${DATA}"`, 'b = "x"', "f(1)"]],
  ["http", ["GET / HTTP/1.1", "Host: a", `Cookie: ${DATA}`, "Accept: b"]],
  ["sql", ["SELECT 1;", `INSERT INTO t VALUES ('${DATA}');`, "SELECT 'a';"]],
];

test("highlight.js: a cut line leaves every color as in the whole text", {
  skip,
}, () => {
  const { highlighter } = core;
  const scoped = hljsGap.hunkScopedHljsHighlighter;
  CONSTRUCTS.forEach(([lang, lines], n) => {
    const name = `${lang} ${n}`;
    assertAsWhole(highlighter, lang, lines, name);
    // A hunk deep in a file, whose lines before it are blank placeholders.
    const deep = [...new Array(200).fill(""), ...lines];
    assertAsWhole(scoped, lang, deep, `${name}, holey`);
    assertAsWhole(
      highlighter,
      lang,
      lines.map((line) => `${line}\r`),
      `${name}, CRLF`,
    );
  });
  // Without the rest the release's fault is back, so the table can see it.
  const { raw } = drawn(CONSTRUCTS[0][1]);
  assert.notDeepEqual(
    tokensByLine(highlighter.getAST(raw, "x", "json"))[2],
    tokensByLine(
      highlighter.getAST(CONSTRUCTS[0][1].join("\n"), "x", "json"),
    )[2],
  );
});

test("past the highlight.js line cap a cut line's hunk keeps its colors", {
  skip,
}, () => {
  const lines = [...new Array(shiki.SYNTAX_LINE_CAP).fill("")];
  lines.push(...CONSTRUCTS[0][1]);
  const got = assertAsWhole(
    hljsGap.hunkScopedHljsHighlighter,
    "json",
    lines,
    "deep json",
  );
  assert.deepEqual(got.at(-3)[1], [["hljs-attr"], '"after"']);
});

test("a cut beside an emoji keeps the colors too", { skip }, () => {
  const emoji = String.fromCodePoint(0x1f600);
  const head = 'const i = "';
  const fill = "a".repeat(DIFF_MAX_LINE_CHARS - 2 - head.length);
  const lines = [`${head}${fill}${emoji}b";`, 'const b = "x";'];
  assert.equal(drawn(lines).shown[0].length, DIFF_MAX_LINE_CHARS - 2);
  assertAsWhole(core.highlighter, "javascript", lines, "emoji");
});

test("Shiki: a cut line leaves every color as in the whole text", {
  skip,
}, async () => {
  const engine = shiki.shikiDiffHighlighter();
  for (const [lang, lines] of [
    ["rust", ["let a = 1;", `let i = "${DATA}";`, 'let b = "x"; // n']],
    ["rust", ["/* one", `*/ let ${NAME};`, 'let b = "x";']],
    ["rust", ["/* one", WORDS, "three */", 'let b = "x";']],
    ["tsx", ["const a = <img", `  src="${DATA}"`, '  alt="x"', "/>;"]],
    ["tsx", [`const t = ${TICK}${WORDS}${TICK};`, "const b = <p>x</p>;"]],
    ["astro", ["---", `const i = "${DATA}";`, "f(1);", "---", "<p>{i}</p>"]],
  ]) {
    assert.equal(await shiki.ensureBuiltinShikiLang(lang), true);
    assertAsWhole(engine, lang, lines, lang);
    const deep = [...new Array(200).fill(""), ...lines];
    assertAsWhole(engine, lang, deep, `${lang}, holey`);
  }
});

/** A JavaScript comment's start, longer than what is drawn of a line. */
const OPENS = `/* ${WORDS}`;

/** The library's own file of `patch`, as the app cuts and colors it. */
function builtFrom(patch, engine) {
  const short = shortenLongLines(patch, DIFF_MAX_LINE_CHARS);
  const side = { fileName: "x", fileLang: "javascript", content: null };
  const file = core.DiffFile.createInstance({
    oldFile: side,
    newFile: side,
    hunks: [short.text],
  });
  file.initRaw();
  file.initSyntax({
    registerHighlighter: withLineRests(engine, file, short.cutLines),
  });
  return { file, cutLines: short.cutLines };
}

const firstColor = ({ nodeList }) =>
  nodeList.find(({ node }) => node.value !== "").wrapper.properties
    .className[0];

test("each side is colored with the rests of its own lines", { skip }, () => {
  // Old and new agree up to the cut; only the old line ends its comment.
  const ends = `${OPENS}${WORDS} */`;
  const open = `${OPENS};${WORDS}`;
  const bodyOf = (name, ...lines) => [
    `-const ${name} = 1;`,
    `+const ${name} = 2;`,
    ...lines,
    " const after = 3;",
  ];
  // The library keeps the colors of a text it has seen, so each has its own name.
  for (const [name, count, isPair, body] of [
    ["old ends it", 3, true, bodyOf("a", `-${ends}`, `+${open}`)],
    ["new ends it", 3, true, bodyOf("b", `-${open}`, `+${ends}`)],
    // A line between the two: both are cut at their end.
    ["old ends it", 4, false, bodyOf("c", `-${ends}`, " f();", `+${open}`)],
  ]) {
    const text = [
      "--- a/x",
      "+++ b/x",
      `@@ -1,${count} +1,${count} @@`,
      ...body,
      "",
    ].join("\n");
    const { file, cutLines } = builtFrom(text, core.highlighter);
    const [oldCut, newCut] = cutLines;
    assert.ok((oldCut.kept === newCut.kept) !== isPair);
    assert.ok(oldCut.rest !== newCut.rest);
    const ended = ["hljs-keyword", "hljs-comment"];
    assert.deepEqual(
      [
        firstColor(file.getOldSyntaxLine(count)),
        firstColor(file.getNewSyntaxLine(count)),
      ],
      name === "old ends it" ? ended : ended.reverse(),
      name,
    );
  }
});

test("two sides drawn alike are colored with their rests only when these agree", {
  skip,
}, () => {
  // The drawn line leaves its comment open, or has ended it.
  const open = OPENS.slice(0, DIFF_MAX_LINE_CHARS - 1);
  const ended = `/*${"x".repeat(DIFF_MAX_LINE_CHARS - 5)}*/`;
  const [keyword, comment] = ["hljs-keyword", "hljs-comment"];
  [
    [open, " */", " b", comment],
    [open, " b", " */", comment],
    [open, " */", "", comment],
    [open, " */", " */", keyword],
    [ended, " /*", " // b", keyword],
    [ended, " // b", " /*", keyword],
    [ended, "", " /*", keyword],
    [ended, " /*", " /*", comment],
  ].forEach(([kept, oldRest, newRest, color], n) => {
    const name = `${n}: ${oldRest} | ${newRest}`;
    const patch = [
      "--- a/x",
      "+++ b/x",
      "@@ -1,4 +1,4 @@",
      // The library keeps the colors of a text it has seen.
      ` let equal${n};`,
      `-${kept}${oldRest}`,
      // Between the two, so that they are no pair: each side has two such lines.
      ` ${kept}${oldRest}`,
      `+${kept}${newRest}`,
      "-const after = 3;",
      `${BACKSLASH} No newline at end of file`,
      "+const after = 3;",
      "",
    ].join("\n");
    const { file } = builtFrom(patch, core.highlighter);
    assert.ok(file._oldFileContent === file._newFileContent, name);
    assert.deepEqual(
      [
        firstColor(file.getOldSyntaxLine(4)),
        firstColor(file.getNewSyntaxLine(4)),
      ],
      [color, color],
      name,
    );
  });
});

test("two sides drawn alike from near their changes are colored as drawn", {
  skip,
}, () => {
  // Each side draws the same three lines. The first and the second open a comment
  // out of sight, the one on the old side, the other on the new one.
  const opens = `/* ${PAD}`;
  const short = PAD.slice(-200);
  const patch = [
    "--- a/x",
    "+++ b/x",
    "@@ -1,4 +1,4 @@",
    `-${opens}2`,
    `+${short}2`,
    `+${opens}3 // */`,
    ` ${short}3 // */`,
    `-${short}3 // */`,
    "-const shifted = 4;",
    `${BACKSLASH} No newline at end of file`,
    "+const shifted = 4;",
    "",
  ].join("\n");
  const { file, cutLines } = builtFrom(patch, core.highlighter);
  assert.ok(file._oldFileContent === file._newFileContent);
  assert.equal(cutLines.filter(({ head }) => head !== "").length, 2);
  for (const { nodeList } of [
    file.getOldSyntaxLine(1),
    file.getNewSyntaxLine(1),
    file.getOldSyntaxLine(2),
    file.getNewSyntaxLine(2),
  ]) {
    const number = nodeList.find(({ node }) => node.value === "1");
    assert.deepEqual(number?.wrapper.properties.className, ["hljs-number"]);
  }
});

test("a cut line added deep in a file leaves the old side as it is", {
  skip,
}, () => {
  const line = 50_000;
  const calls = [];
  const engine = Object.create(hljsGap.hunkScopedHljsHighlighter, {
    getAST: {
      value: (raw, ...args) => {
        calls.push(raw);
        return hljsGap.hunkScopedHljsHighlighter.getAST(raw, ...args);
      },
    },
  });
  const added = `/* ${"lorem, ".repeat(700)}*/`;
  const { file } = builtFrom(
    [
      "--- a/x",
      "+++ b/x",
      `@@ -${line - 1},2 +${line - 1},3 @@`,
      " let a = 1;",
      `+${added}`,
      " const z = 1;",
      "",
    ].join("\n"),
    engine,
  );
  const before = `${"\n".repeat(line - 2)}let a = 1;\n`;
  const drawnLine = added.slice(0, DIFF_MAX_LINE_CHARS - 1);
  // The library gives both sides the same number of lines.
  const oldText = `${before}const z = 1;\n\n`;
  assert.ok(file._oldFileContent === oldText);
  assert.ok(file._newFileContent === `${before}${drawnLine}\nconst z = 1;\n`);
  // One pass for each side, the new one's with the rest.
  assert.equal(calls.length, 2);
  assert.ok(calls[0] === oldText);
  assert.ok(calls[1] === `${before}${added}\nconst z = 1;\n`);
  assert.deepEqual(
    [
      file.getOldSyntaxLine(line - 1),
      file.getOldSyntaxLine(line),
      file.getNewSyntaxLine(line - 1),
      file.getNewSyntaxLine(line),
      file.getNewSyntaxLine(line + 1),
    ].map(firstColor),
    [
      "hljs-keyword",
      "hljs-keyword",
      "hljs-keyword",
      "hljs-comment",
      "hljs-keyword",
    ],
  );
});

test("equal drawn lines of one side each keep their own rest", {
  skip,
}, () => {
  const kept = OPENS.slice(0, DIFF_MAX_LINE_CHARS - 1);
  const lines = [
    // As long as a drawn line, so not cut: it leaves its comment open.
    kept,
    "a */ f(1);",
    `${OPENS} */`,
    "f(2);",
    OPENS,
    "b */ f(3);",
  ];
  const { shown } = drawn(lines);
  assert.ok(shown[0] === shown[2] && shown[2] === shown[4]);
  assertAsWhole(core.highlighter, "javascript", lines, "equal lines");
});

/** A hunk that changes `was` to `now` and nothing else: both sides' lines, drawn
 *  from near the change, have the colors `engine` gives them in the whole text. */
function assertPairAsWhole(engine, lang, [before, was, now, after], context) {
  const text = [
    ...before.map((line) => ` ${line}`),
    `-${was}`,
    `+${now}`,
    ...after.map((line) => ` ${line}`),
  ].join("\n");
  const short = shortenLongLines(text, DIFF_MAX_LINE_CHARS);
  assert.equal(short.nearChange, 2, context);
  const sideOf = (from, marker) =>
    from
      .split("\n")
      .filter((line) => line[0] === marker || line[0] === " ")
      .map((line) => line.slice(1));
  const [oldRaw, newRaw] = ["-", "+"].map((marker) =>
    sideOf(short.text, marker).join("\n"),
  );
  const wrapped = withLineRests(engine, fileOf(newRaw, oldRaw), short.cutLines);
  for (const [raw, marker] of [
    [oldRaw, "-"],
    [newRaw, "+"],
  ]) {
    const ast = wrapped.getAST(raw, "x", lang);
    assert.ok(flatten(ast) === raw, `${context}: the drawn text`);
    const got = tokensByLine(ast);
    const shown = raw.split("\n");
    const lines = sideOf(text, marker);
    tokensByLine(engine.getAST(lines.join("\n"), "x", lang)).forEach(
      (whole, i) => {
        const from =
          i === before.length
            ? short.cutLines.find(
                (line) => line.marker === marker && line.head !== "",
              ).head.length
            : 0;
        assert.ok(
          isDeepStrictEqual(got[i], partOf(whole, from, shown[i].length)),
          `${context}: line ${i} of side ${marker}`,
        );
      },
    );
  }
}

/** Plain marks, which stay as they are in front of and behind what is drawn. */
const PAD = "1, ".repeat(1500);
const PAIRS = [
  ["json", ["{"], (n) => `  "a": [${PAD}"b${n}", ${PAD}2],`, ['"c": "d"', "}"]],
  // Inside a string, which also starts and ends out of sight.
  ["json", ["{"], (n) => `  "a": "${PAD}${n}${PAD}",`, ['"c": "d"', "}"]],
  [
    "javascript",
    ["let a = 1;"],
    (n) => `f([${PAD}2]); /* ${PAD}${n}${PAD} */ let b = "x";`,
    ["let c = 2;"],
  ],
  // The first line of its side.
  ["javascript", [], (n) => `/* ${PAD}${n} */ let b = 1;`, ["let c = 2;"]],
  // After a comment that ends out of sight, and in front of one that stays open.
  [
    "javascript",
    ["/* a"],
    (n) => `${PAD} */ f([${PAD}"${n}"]); /* ${PAD}`,
    ["b */ let c = 2;"],
  ],
  [
    "css",
    ["a { top: 0 }"],
    (n) => `/* ${PAD}*/ b { top: ${n}px }`,
    ["c { left: 0 }"],
  ],
  ["python", ["a = 1"], (n) => `b = [${PAD}"${n}"] # ${PAD}`, ['c = "x"']],
  ["xml", ["<a>"], (n) => `<!-- ${PAD}--><b c="${n}">${PAD}</b>`, ["</a>"]],
];

test("highlight.js: a pair drawn from near its change is colored as the whole lines", {
  skip,
}, () => {
  for (const [n, [lang, before, line, after]] of PAIRS.entries()) {
    const name = `${lang} ${n}`;
    const rows = [before, line("old"), line("new"), after];
    assertPairAsWhole(core.highlighter, lang, rows, name);
    const deep = [...new Array(200).fill(""), ...before];
    assertPairAsWhole(
      hljsGap.hunkScopedHljsHighlighter,
      lang,
      [deep, ...rows.slice(1)],
      `${name}, holey`,
    );
    const crlf = [
      before.map((text) => `${text}\r`),
      `${line("old")}\r`,
      `${line("new")}\r`,
      after.map((text) => `${text}\r`),
    ];
    assertPairAsWhole(core.highlighter, lang, crlf, `${name}, CRLF`);
  }
});

test("Shiki: a pair drawn from near its change is colored as the whole lines", {
  skip,
}, async () => {
  const engine = shiki.shikiDiffHighlighter();
  for (const [lang, before, line, after] of [
    ["rust", ["let a = 1;"], (n) => `let i = "${PAD}${n}${PAD}";`, ["f(1);"]],
    ["rust", ["/* a"], (n) => `${PAD}*/ f("${n}"); /* ${PAD}`, ["b */ g(1);"]],
    ["tsx", ["let a = ["], (n) => `${PAD}<p b="${n}">x</p>, ${PAD}`, ["];"]],
  ]) {
    assert.equal(await shiki.ensureBuiltinShikiLang(lang), true);
    const rows = [before, line("old"), line("new"), after];
    assertPairAsWhole(engine, lang, rows, lang);
  }
});

test("a file's header that reads like one of a pair doesn't take its place", {
  skip,
}, () => {
  // Drawn, the old line is the header without its first dash.
  const path = `-- a/${"p".repeat(195)}`;
  const line = (n) => `/* ${PAD}${path}${n} */ let b = 1;`;
  const patch = [
    `-${path}1 */ let b = 1;`,
    "+++ b/x",
    "@@ -1,2 +1,2 @@",
    `-${line(1)}`,
    `+${line(2)}`,
    " const headers = 3;",
    "",
  ].join("\n");
  const { file, cutLines } = builtFrom(patch, core.highlighter);
  assert.ok(patch.startsWith(`-${cutLines[0].kept}\n`));
  for (const drawnLine of [file.getOldSyntaxLine(1), file.getNewSyntaxLine(1)])
    assert.equal(firstColor(drawnLine), "hljs-comment");
});

test("an uncut line that reads like one of a pair keeps its own colors", {
  skip,
}, () => {
  // Drawn, the pair's comments look like bare words, as these two lines are.
  const line = (n) => `/* ${PAD}let ${n} = 1;`;
  const { text } = shortenLongLines(
    `-${line("old")}\n+${line("new")}`,
    DIFF_MAX_LINE_CHARS,
  );
  const [was, now] = text.split("\n");
  assert.ok(was.slice(1).endsWith("let old = 1;"));
  const rows = [
    [was.slice(1), now.slice(1), "let a = 1;"],
    line("old"),
    line("new"),
    ["b */ let c = 2;"],
  ];
  assertPairAsWhole(core.highlighter, "javascript", rows, "twins");
});

/** An engine that colors each digit and counts its calls. */
function digitEngine(change = (text) => text) {
  const calls = [];
  return {
    calls,
    name: "digits",
    getAST: (raw) => {
      calls.push(raw);
      const children = change(raw)
        .split(/(\d)/)
        .map((value, i) =>
          i % 2 === 0
            ? { type: "text", value }
            : {
                type: "element",
                tagName: "span",
                properties: { className: ["digit"] },
                children: [{ type: "text", value }],
              },
        );
      return { type: "root", children, data: { language: "digits" } };
    },
  };
}

test("the rest's own nodes are gone, and the tree's data stays", () => {
  const { raw, cutLines } = drawn(["a1", `${"b".repeat(4000)}23 4`, "5c"]);
  const engine = digitEngine();
  const wrapped = withLineRests(engine, fileOf(raw), cutLines);
  const ast = wrapped.getAST(raw);
  assert.ok(flatten(ast) === raw);
  assert.deepEqual(ast.data, { language: "digits" });
  const digits = ast.children.filter((node) => node.type === "element");
  assert.deepEqual(digits.map(flatten), ["1", "5"]);
  assert.ok(ast.children.every((node) => flatten(node) !== ""));
  // Everything else is the engine's own.
  assert.equal(wrapped.name, "digits");
  assert.equal(wrapped.type, engine.type);
  assert.equal(engine.calls.length, 1);
});

test("a listed line that isn't in the text leaves the later ones their place", () => {
  const line = (kept, rest) => ({ marker: "+", head: "", kept, rest });
  const engine = digitEngine();
  withLineRests(engine, fileOf("b\na"), [
    line("a", ""),
    line("b", "1"),
    line("a", "2"),
  ]).getAST("b\na");
  assert.deepEqual(engine.calls, ["b1\na2"]);
});

test("an engine that loses text colors what is drawn", () => {
  const { raw, cutLines } = drawn(["a1", `${NAME} 2`, "3c"]);
  const lossy = digitEngine((text) =>
    // One character for another: the length alone wouldn't tell.
    text.length > raw.length ? text.replace("a", "z") : text,
  );
  const ast = withLineRests(lossy, fileOf(raw), cutLines).getAST(raw);
  assert.ok(flatten(ast) === raw);
  assert.ok(isDeepStrictEqual(lossy.calls.at(-1), raw));
});

test("nothing to put back: the engine itself, or its own answer", () => {
  const engine = digitEngine();
  const short = drawn(["a1", "b2"]);
  assert.equal(
    withLineRests(engine, fileOf(short.raw), short.cutLines),
    engine,
  );
  // A text that is neither side's.
  const { raw, cutLines } = drawn([NAME, "1"]);
  const wrapped = withLineRests(engine, fileOf(raw), cutLines);
  wrapped.getAST("another");
  // A side that holds only one of its two cut lines.
  const two = drawn([NAME, "1", `${NAME}b`]);
  const half = two.raw.slice(0, two.raw.indexOf("\n") + 2);
  withLineRests(engine, fileOf(half), two.cutLines).getAST(half);
  assert.ok(isDeepStrictEqual(engine.calls, ["another", half]));
});

test("a text past a limit is colored as the drawn text alone", { skip }, () => {
  // Each rest has about 13,000 characters; together they pass 64,000.
  const many = new Array(6).fill(`/* ${"lorem, ipsum ".repeat(1300)}*/`);
  // The first line opens a template, and the one that closes it is too long.
  const opens = `${"f(1); ".repeat(700)}const t = ${TICK}open`;
  const closes = `${"f(1); ".repeat(700)}${"w, ".repeat(6000)}${TICK};`;
  for (const lines of [
    [...many, "const z = 1;"],
    ["let a = 1;", opens, "middle", closes, "const z = 1;"],
  ]) {
    const { raw, cutLines } = drawn(lines);
    const engine = core.highlighter;
    assert.equal(withLineRests(engine, fileOf(raw), cutLines), engine);
  }
});

test("shortening a rest makes no comment mark, and keeps one beside a long word", {
  skip,
}, () => {
  const pad = "f(1); ".repeat(700).slice(0, DIFF_MAX_LINE_CHARS - 1);
  // A slash among what is dropped, in front of a star, and a comment glued to a
  // long word, whose first word alone is longer than the kept end of a run.
  const slash = `${"a".repeat(260)}/${"b".repeat(40)}`;
  const glued = `${"a".repeat(300)}//generated-by-the-pattern-builder-v1, see ${TICK}y`;
  for (const [lang, lines] of [
    ["javascript", ["let a = 1;", `${pad} k = ${slash}*2;`, "let z = 1;"]],
    ["css", ["a { top: 0 }", `b { --x:${pad} ${slash}*2 }`, "c { top: 0 }"]],
    ["c", ["int a = 1;", `${pad} k = ${slash}*2;`, 'char *s = "x";']],
    ["javascript", ["let a = 1;", `${pad} x=${glued}`, "let z = 1;"]],
  ]) {
    assertAsWhole(core.highlighter, lang, lines, lang);
    const { raw, shown, cutLines } = drawn(lines);
    const cut = lines[1].length - shown[1].length;
    assert.ok(cutLines[0].rest.length < cut, `${lang}: a shortened rest`);
    // The release gets these right, so the rest must not make them worse.
    const last = tokensByLine(core.highlighter.getAST(raw, "x", lang)).at(-1);
    const whole = core.highlighter.getAST(lines.join("\n"), "x", lang);
    assert.deepEqual(last, tokensByLine(whole).at(-1));
  }
});

/** `length` characters of base64, the same on every run. */
function base64(length) {
  const letters =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let seed = 7;
  let text = "";
  while (text.length < length) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    text += letters[seed >>> 26];
  }
  return text;
}

test("a large embedded image leaves every color as in the whole text", {
  skip,
}, () => {
  const image = base64(300_000);
  assert.ok(image.includes("//") && image.includes("+/"));
  for (const [lang, lines] of [
    [
      "json",
      ["{", `  "image": "${image}",`, '  "after": "b",', '  "n": 1', "}"],
    ],
    [
      "javascript",
      ["let a = 1;", `const i = "${image}";`, 'const b = "x"; // n', "f(b);"],
    ],
  ])
    assertAsWhole(core.highlighter, lang, lines, lang);
});

test("a shortened run keeps its meaning for the lines after it", {
  skip,
}, () => {
  const pad = (unit, length) =>
    unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  const blanks = " ".repeat(1532);
  const value = pad("the value is not ", 1277);
  const data = (length) => base64(length).replace(/[+/]/g, "A");
  for (const [lang, lines] of [
    // Underscores that open and close, with blanks between them.
    [
      "markdown",
      [
        `${pad("word ", 3844)}_${blanks}"${value}"""${"_".repeat(959)}`,
        "",
        `Some *text* and _more_ with ${TICK}code${TICK}.`,
        "",
        "## Title",
        "- item [link](http://x.y)",
      ],
    ],
    // A comment's mark between two stretches of bare data.
    [
      "javascript",
      [
        `${pad("f(1); ", 3999)}x = ${data(3000)}//${data(3000)} ${TICK}a`,
        "const a = 1;",
        "function f(b) { return b + 1; }",
      ],
    ],
  ]) {
    assertAsWhole(core.highlighter, lang, lines, lang);
    assert.ok(restAndCut(lines).rest.length < restAndCut(lines).cut.length);
  }
});

/** What the highlighter gets of a first line past the cut, and what was cut. */
function restAndCut(lines) {
  const { shown, cutLines } = drawn(lines);
  return { rest: cutLines[0].rest, cut: lines[0].slice(shown[0].length) };
}

test("a mark that ends something is not lost in a long name", { skip }, () => {
  const report = "See the report. ".repeat(249).padEnd(3999, " ");
  const link = (path) => [
    `${report} https://example.org/${path}`,
    "",
    "# Title",
  ];
  const hex = "0123456789abcdef";
  const id = "9cebc43316f826c29f1d3e6203f762d4c4cf1f91";
  const code = (rest) => [
    `${"f(1); ".repeat(666)}   const ${rest}`,
    "const z = 1;",
  ];
  // An expression with a comment right behind it, whose apostrophe opens nothing.
  const expression = (comment, times = 60) =>
    code(`re = /${"abcd".repeat(times)}${comment}, don't edit`);
  const manyLengths = Array.from(
    { length: 175 },
    (_, i) => `a${"_".repeat(i + 1)}`,
  ).join("");
  for (const [lang, lines, isShorter] of [
    [
      "markdown",
      link(`project/tests/__tests__/${hex.repeat(14)}/button.test.ts`),
      false,
    ],
    [
      "markdown",
      link(
        `assets/release-2026-12-31-x__tests__${hex.repeat(16)}/button.test.ts`,
      ),
      true,
    ],
    [
      "markdown",
      [
        `${report}${"a".repeat(31)}${"_".repeat(300)}${"b".repeat(300)}`,
        "",
        "# Title",
      ],
      true,
    ],
    [
      "javascript",
      expression("/i//generated-by-the-pattern-builder-v1"),
      false,
    ],
    ["javascript", expression(`///${id}`), false],
    ["javascript", expression(`/i//src/${id}`), false],
    ["javascript", expression(`/i//src/${id}`, 240), true],
    ["typescript", code(`${manyLengths}z = 1;`), true],
  ]) {
    assertAsWhole(core.highlighter, lang, lines, lang);
    const { rest, cut } = restAndCut(lines);
    assert.equal(rest.length < cut.length, isShorter, lang);
  }
});

test("cut lines cost no engine calls of their own", () => {
  const { raw, cutLines } = drawn([
    "/* a",
    ...new Array(10).fill(WORDS),
    "*/",
    "f();",
  ]);
  const { tokenize, segments } = fakeTokenizer();
  const engine = { getAST: (text) => gapIsolatedAst(text, tokenize) };
  withLineRests(engine, fileOf(raw), cutLines).getAST(raw);
  assert.equal(segments.length, 1);

  const holey = [...new Array(200).fill(""), ...raw.split("\n")];
  const deep = holey.join("\n");
  withLineRests(engine, fileOf(deep), cutLines).getAST(deep);
  assert.equal(segments.length, 2);
});

// --- Deep nesting -----------------------------------------------------------

/** How deep the elements of `ast` nest, without recursion. */
function depthOf(ast) {
  let depth = 0;
  let level = [ast];
  for (;;) {
    level = level.flatMap((n) => n.children.filter((c) => c.children));
    if (level.length === 0) return depth;
    depth++;
  }
}

/** A tree of `levels` spans inside each other, each with text on both sides. */
function nestedTree(levels) {
  let node = { type: "text", value: "x" };
  for (let level = levels; level >= 1; level--)
    node = {
      type: "element",
      tagName: "span",
      properties: { className: [`l${level}`] },
      children: [
        { type: "text", value: "a" },
        node,
        { type: "text", value: "b" },
      ],
    };
  return { type: "root", children: [node] };
}

test("nesting past the limit becomes text of the element at the limit", () => {
  const levels = 100_000;
  const raw = `${"a".repeat(levels)}x${"b".repeat(levels)}`;
  const ast = gapIsolatedAst(raw, () => nestedTree(levels));
  assert.equal(depthOf(ast), MAX_NESTING);
  assert.ok(flatten(ast) === raw);
  let deepest = ast.children[0];
  while (deepest.children[1]) deepest = deepest.children[1];
  assert.deepEqual(deepest.properties.className, [`l${MAX_NESTING}`]);

  // At the limit the tokenizer's own tree comes back, untouched.
  const within = nestedTree(MAX_NESTING);
  assert.equal(limitNesting(within), within);
  assert.deepEqual(within, nestedTree(MAX_NESTING));
});

const OPEN = `${TICK}$`.concat("{");
const CLOSE = `}${TICK}`;
/** highlight.js as it is before a test puts the wrapper on it. */
const plain = core && {
  ...core.highlighter.getHighlighterEngine(),
};

test("a detected language's tree is limited too", { skip }, () => {
  hljsGap.installHljsGapIsolation();
  const engine = core.highlighter.getHighlighterEngine();
  const code = [
    "export default async function f(x) {",
    "  if (typeof x === 'undefined') throw new Error(x);",
    `  const t = ${OPEN.repeat(150)}1${CLOSE.repeat(150)};`,
    "}",
  ].join("\n");
  for (const raw of [code, `${"\n".repeat(200)}${code}`]) {
    const unlimited = plain.highlightAuto(raw);
    assert.equal(unlimited.data.language, "javascript");
    assert.ok(depthOf(unlimited) > MAX_NESTING);
    const ast = engine.highlightAuto(raw);
    assert.equal(depthOf(ast), MAX_NESTING);
    assert.ok(flatten(ast) === raw);
  }
});

test("a very deeply nested diff builds on every highlight.js route", {
  skip,
}, () => {
  hljsGap.installHljsGapIsolation();
  const build = (lines, highlighter) => {
    const patch = [
      "--- a/x.js",
      "+++ b/x.js",
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
      "",
    ].join("\n");
    const side = { fileName: "x.js", fileLang: "javascript", content: null };
    const short = shortenLongLines(patch, DIFF_MAX_LINE_CHARS);
    const file = core.DiffFile.createInstance({
      oldFile: side,
      newFile: side,
      hunks: [short.text],
    });
    file.initRaw();
    file.initSyntax({
      registerHighlighter: withLineRests(highlighter, file, short.cutLines),
    });
    file.buildUnifiedDiffLines();
    return file.getNewSyntaxLine(lines.length);
  };
  const nested = (per, rows) => [
    ...new Array(rows).fill(OPEN.repeat(per)),
    "1",
    ...new Array(rows).fill(CLOSE.repeat(per)),
    "const z = 1;",
  ];
  // The control: the engine's own tree overflows the library's recursion.
  const unlimited = {
    ...hljsGap.hunkScopedHljsHighlighter,
    processAST: core.processAST,
    getAST: (raw) => plain.highlight("javascript", raw),
  };
  assert.throws(() => build(nested(1000, 5), unlimited), RangeError);

  for (const lines of [
    nested(1300, 1),
    nested(1000, 5),
    nested(30, 100),
    nested(10, 400),
    // Lines cut inside the nesting.
    nested(2000, 2),
  ])
    for (const route of [core.highlighter, hljsGap.hunkScopedHljsHighlighter])
      assert.equal(build(lines, route).value, "const z = 1;\n");
});
