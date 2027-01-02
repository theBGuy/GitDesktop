// Pins the file viewer's text arithmetic (src/features/files/): what a selection copies, where a
// line goes when the file changes, the line number field, a version's words, and the find marks
// of one drawn line. The imports reach into src/ under Node's type stripping; no install.
import assert from "node:assert/strict";
import { test } from "node:test";

import { splitLines } from "../src/features/files/file-text.ts";
import {
  carriedLine,
  comparePositions,
  textBetween as copied,
  digitsOf,
  keptLine,
  movedBlock,
  movedLine,
  typedLine,
} from "../src/features/files/line-positions.ts";
import { hiddenMark, rowSegments } from "../src/features/files/row-segments.ts";
import {
  childOfParentRev,
  versionLabel,
} from "../src/features/files/version-label.ts";
import { findInLines } from "../src/features/find/find-text.ts";

const at = (line, column) => ({ line, column });

test("a copy keeps the file's own line endings", () => {
  for (const [text, a, b, want] of [
    ["ab\ncd\nef\n", at(0, 1), at(2, 1), "b\ncd\ne"],
    ["ab\r\ncd\r\nef\r\n", at(0, 1), at(2, 1), "b\r\ncd\r\ne"],
    ["ab\r\ncd\nef", at(0, 1), at(2, 1), "b\r\ncd\ne"],
    // A CR on its own is a character of its line.
    ["a\rb\ncd", at(0, 1), at(1, 1), "\rb\nc"],
    ["ab\ncd", at(1, 0), at(1, 2), "cd"],
    ["ab\ncd", at(0, 2), at(1, 0), "\n"],
    ["ab\ncd", at(0, 0), at(0, 1), "a"],
    ["ab\ncd", at(1, 1), at(1, 2), "d"],
    ["\n\n", at(0, 0), at(1, 0), "\n"],
  ]) {
    assert.equal(copied(text, a, b), want, JSON.stringify([text, a, b]));
    assert.equal(copied(text, b, a), want, "the ends in the other order");
  }
});

test("a copy from the first character to the last leaves the final line break", () => {
  for (const [text, want] of [
    ["ab\ncd\n", "ab\ncd"],
    ["ab\r\ncd\r\n", "ab\r\ncd"],
    ["ab\ncd", "ab\ncd"],
    ["x", "x"],
    ["a\n\n", "a\n"],
  ]) {
    const lines = splitLines(text);
    const last = at(lines.length - 1, lines.at(-1).length);
    assert.equal(copied(text, at(0, 0), last), want, JSON.stringify(text));
    assert.equal(copied(text, last, at(0, 0)), want, JSON.stringify(text));
  }
  // Short of either end it stops where the selection stops.
  assert.equal(copied("ab\ncd\n", at(0, 0), at(1, 1)), "ab\nc");
  assert.equal(copied("ab\ncd\n", at(0, 1), at(1, 2)), "b\ncd");
});

test("a copy of one place is empty", () => {
  assert.equal(copied("\n", at(0, 0), at(0, 0)), "");
  assert.equal(copied("ab\n", at(0, 1), at(0, 1)), "");
  assert.ok(comparePositions(at(1, 0), at(0, 9)) > 0);
});

test("a copy takes a long line whole, past what is drawn of it", () => {
  const long = "x".repeat(9_000);
  const text = `a\n${long}\nb\n`;
  assert.equal(copied(text, at(0, 1), at(1, 9_000)), `\n${long}`);
  assert.equal(copied(text, at(1, 4_000), at(2, 1)).length, 5_000 + 2);
});

test("a line is found again after the file changed", () => {
  const old = ["a", "b", "c", "d", "e"];
  for (const [name, next, index, want] of [
    ["unchanged", old, 2, 2],
    ["lines added above", ["x", "y", ...old], 2, 4],
    ["lines added below", [...old, "x", "y"], 2, 2],
    ["the last line, lines added above", ["x", ...old], 4, 5],
    [
      "added in the middle, a line above it",
      ["a", "b", "x", "c", "d", "e"],
      1,
      1,
    ],
    [
      "added in the middle, a line below it",
      ["a", "b", "x", "c", "d", "e"],
      3,
      4,
    ],
    ["the line itself changed", ["a", "b", "C", "d", "e"], 2, 2],
    ["the line went", ["a", "b", "d", "e"], 2, 2],
    ["moved with the next line", ["a", "x", "y", "b", "c", "e"], 1, 3],
    ["alike, but among other lines", ["a", "x", "c", "b", "y", "e"], 1, 1],
    ["emptied to one line", ["z"], 3, 0],
    ["emptied", [], 3, 0],
    ["the last line went", ["a", "b", "c", "d"], 4, 3],
  ])
    assert.equal(keptLine(old, next, index), want, name);
});

test("blank and repeated lines don't pull a place away", () => {
  // The blank line at 2 was replaced; another blank line is no reason to move.
  assert.equal(keptLine(["a", "b", "", "c"], ["a", "", "x", "c"], 2), 2);
  // Of two brackets under the same line, the nearer one.
  const old = ["a", "p", "q", "x", "}", "r", "z"];
  const next = ["b", "x", "}", "1", "x", "}", "2", "3", "z"];
  assert.equal(keptLine(old, next, 4), 5);
  // Repeated lines count as the same from the top first.
  assert.equal(keptLine(["}", "}"], ["}", "}", "}"], 1), 1);
});

test("a line between two edits keeps its place, blank and repeated ones too", () => {
  const old = Array.from({ length: 40 }, (_, k) => [
    `function f${k}() {`,
    "  if (ready) {",
    "    run();",
    "  }",
    "}",
    "",
  ]).flat();
  const next = [
    ...["a", "b", "c", "d", "e"].map((name) => `import ${name};`),
    ...old.slice(0, -1),
    "// the end",
  ];
  for (let i = 0; i < old.length - 1; i++)
    assert.equal(keptLine(old, next, i), i + 5, `line ${i}`);
  // Edited itself, a line still has twins in the other functions. The lines above say which is it.
  for (let i = 12; i < old.length - 1; i++) {
    const edited = next.with(i + 5, `${old[i]} // now`);
    assert.equal(keptLine(old, edited, i), i + 5, `line ${i}, edited`);
  }
});

test("the line that stands for another says which way from it it was", () => {
  const six = ["A", "B", "C", "D", "E", "F"];
  for (const [name, old, next, line, want] of [
    ["the line itself", six, ["x", ...six], 1, [2, 0]],
    ["edited", six, six.with(1, "b"), 1, [1, 0]],
    ["gone", six, six.toSpliced(1, 1), 1, [1, 1]],
    ["gone, a line added near it", six, ["A", "C", "x", "D"], 1, [1, 1]],
    ["gone, and nothing below it", six, six.slice(0, 5), 5, [4, -1]],
    ["moved with the next", six, ["A", "D", "E", "F", "B", "C"], 1, [4, 0]],
    ["moved alone", six, ["A", "C", "D", "E", "F", "B"], 1, [5, 0]],
    [
      "indented, as another is already",
      ["A", "B", "x", "  B", "C"],
      ["A", "  B", "x", "  B", "C"],
      1,
      [1, 0],
    ],
    // Equal lines on both sides: the one below stands for it.
    [
      "gone between two alike",
      ["A", "x", "B", "x", "C"],
      ["A", "x", "x", "C"],
      2,
      [2, 1],
    ],
    ["gone, all others indented", ["A", "B", "C"], ["  A", "  C"], 1, [1, 1]],
  ]) {
    const { at, was } = carriedLine(old, next, line);
    assert.deepEqual([at, was], want, name);
  }
  // Too far away to be looked for, so it counts as edited.
  const far = Array.from({ length: 2_000 }, (_, i) => `line ${i}`);
  const ahead = (away) => carriedLine(far, [far[10 + away]], 10).was;
  assert.equal(ahead(1_000), 1);
  assert.equal(ahead(1_001), 0);
});

test("a line that is gone goes by the nearest one above that is not", () => {
  const old = ["a", "b", "c", "d", "e", "f"];
  // "c" and "d" were rewritten, under a new first line.
  const next = ["new", "a", "b", "C", "D", "e", "F"];
  assert.equal(keptLine(old, next, 2), 3);
  assert.equal(keptLine(old, next, 3), 4);
  // Too far down to go by any: the line with its number.
  const far = (word, count) =>
    Array.from({ length: count }, (_, i) => `${word} ${i}`);
  const from = ["a", "b", ...far("x", 80)];
  assert.equal(keptLine(from, ["b", ...far("y", 80)], 70), 70);
  // Held to what is left of the part that changed, and to the file.
  assert.equal(keptLine([...far("x", 80), "z"], ["y", "z"], 70), 1);
});

test("a stretch that was only indented keeps its lines", () => {
  const old = Array.from({ length: 200 }, (_, i) =>
    i % 5 === 4 ? `${" ".repeat((i % 3) * 2)}}` : `  call(${i});`,
  );
  const next = [
    ...old.slice(0, 50),
    "if (ready) {",
    ...old.slice(50, 181).map((line) => `  ${line}`),
    "}",
    ...old.slice(181),
  ];
  assert.equal(keptLine(old, next, 150), 151);
  for (let i = 50; i <= 180; i++)
    assert.equal(keptLine(old, next, i), i + 1, `line ${i}`);
});

test("a line whose outer spaces changed and whose length didn't is still itself", () => {
  // A line is added above each: without one the line's own number is the right answer.
  const check = (old, changed) => {
    assert.deepEqual(
      changed.map((line) => line.length),
      old.map((line) => line.length),
    );
    assert.ok(changed.every((line, i) => line !== old[i]));
    const next = ["added", ...changed];
    assert.deepEqual(
      old.map((_, i) => keptLine(old, next, i)),
      old.map((_, i) => i + 1),
    );
  };
  check(["\ta", "\tb", "\tc"], [" a", " b", " c"]);
  const calls = Array.from({ length: 200 }, (_, i) => `call(${i});`);
  check(
    calls.map((call) => `\t${call}`),
    calls.map((call) => ` ${call}`),
  );
  check(["a ", "b ", "c "], [" a", " b", " c"]);
});

test("a search with nothing to find ends after one look at the file", () => {
  let reads = 0;
  const counted = (word, length) =>
    new Proxy([], {
      get(_, key) {
        if (key === "length") return length;
        reads++;
        return `${word} ${String(key)}`;
      },
    });
  keptLine(counted("a", 1_000_000), counted("b", 1_000_000), 500_000);
  assert.ok(reads < 1_100_000, `${reads} lines read`);
});

test("a large file that shrank to one line or none doesn't slow the search", () => {
  const old = Array(10_000_000).fill("x");
  for (const next of [["y"], []]) {
    // The best of three, so that one pause of the machine isn't taken for the search.
    const took = [1, 2, 3].map(() => {
      const start = performance.now();
      assert.equal(keptLine(old, next, old.length - 1), 0);
      return performance.now() - start;
    });
    assert.ok(Math.min(...took) < 500, `${next.length} left: ${took} ms`);
  }
});

test("lines of very many spaces don't slow the search", () => {
  const spaces = " ".repeat(300_000);
  const cases = {
    "one line, against a whole file": [
      ["before", `${" ".repeat(400_000)}abc`, "after"],
      Array(20_000).fill("def"),
      1,
    ],
    "many lines, against each other": [
      Array.from({ length: 51 }, (_, i) =>
        i % 17 === 0 ? "no" : `${spaces}x`,
      ),
      Array(60).fill(`${spaces} x`),
      50,
    ],
    "many lines, against others as long": [
      Array.from({ length: 51 }, (_, i) =>
        i % 17 === 0 ? "no" : `${spaces}x`,
      ),
      Array(60).fill(`\t${spaces.slice(1)}x`),
      50,
    ],
    "many lines, each long enough to be remembered": [
      Array.from({ length: 66 }, (_, i) => (i % 16 === 0 ? "z" : "x")),
      Array(15_000).fill(`${" ".repeat(490)}x`),
      55,
    ],
  };
  for (const [name, [old, next, index]] of Object.entries(cases)) {
    // The best of three, so that one pause of the machine isn't taken for the search.
    const took = [1, 2, 3].map(() => {
      const start = performance.now();
      keptLine(old, next, index);
      return performance.now() - start;
    });
    assert.ok(Math.min(...took) < 500, `${name}: ${took} ms`);
  }
});

test("a line whose neighbors all changed goes by its text, if that is there once", () => {
  const old = ["before", "target", "after"];
  assert.equal(movedLine(old, ["before", "in", "target", "in", "after"], 1), 2);
  assert.equal(
    movedLine(old, ["target", "x", "target", "y", "after"], 1),
    null,
  );
  assert.equal(movedLine(old, ["before", "x", "after"], 1), null);
  assert.equal(movedLine(old, old, 1), 1);
  assert.equal(movedLine(old, ["other"], 3), null);
  // Of several, the one with its number is taken for it.
  assert.equal(movedLine(old, ["x", "target", "target"], 1), 1);
  // Deleted, with one like it left further down.
  const braces = ["one", "}", "two", "three", "}", "four"];
  const left = ["ONE", "TWO", "THREE", "}", "FOUR"];
  assert.equal(movedLine(braces, left, 1), null);
});

test("a text over lines is found again as it was, or not at all", () => {
  /** From the start of one line to the end of another. */
  const moved = (old, next, a, b) =>
    movedBlock(old, next, at(a, 0), at(b, old[b].length));
  const five = ["a", "b", "c", "d", "e"];
  for (const [name, old, next, a, b, want] of [
    ["lines added above", five, ["x", "y", ...five], 1, 3, 2],
    ["lines added below", five, [...five, "x"], 2, 4, 0],
    ["a line above went", five, five.slice(1), 2, 4, -1],
    ["the whole file", five, ["x", ...five, "y"], 0, 4, 1],
    ["a line of it changed", five, five.with(2, "C"), 1, 3, null],
    ["a line added in it", five, five.toSpliced(2, 0, "x"), 1, 3, null],
    ["a line of it went", five, five.toSpliced(2, 1), 1, 3, null],
    ["its first line went", five, five.toSpliced(1, 1), 1, 3, null],
    ["its ends traded places", five, ["a", "d", "c", "b", "e"], 1, 3, null],
    ["its ends fell together", ["s", "m", "s"], ["s"], 0, 2, null],
    ["past the end", five, ["a", "b"], 3, 4, null],
    ["everything went", five, [], 0, 4, null],
    [
      "twins, the first two went",
      ["h", "}", "}", "m", "}", "}", "t"],
      ["h", "m", "}", "}", "t"],
      4,
      5,
      -2,
    ],
    [
      "twins, a line added above",
      ["h", "}", "}", "m", "}", "}", "t"],
      ["x", "h", "}", "}", "m", "}", "}", "t"],
      4,
      5,
      1,
    ],
  ]) {
    const [from, to] = [at(a, 0), at(b, old[b].length)];
    assert.equal(movedBlock(old, next, from, to), want, name);
    assert.equal(movedBlock(old, next, to, from), want, `${name}, backward`);
    assert.equal(movedBlock(old, old, from, to), 0, "the same text");
  }
  // Its first line is taken for a twin that stands nearer, its last one isn't.
  const old = ["}", "", "test", "fn b", "  b", "}"];
  const next = ["}", "", "test", "fn a", "  a", "}", "", ...old.slice(2)];
  assert.equal(movedLine(old, next, 2), 2);
  assert.equal(moved(old, next, 2, 3), 5);
  // Both are, so the whole of it is looked for, and it has to be there once.
  const inner = ["{", "return", "}"];
  const outer = ["head", ...inner, "tail"];
  const around = (...lines) => ["head", "{", "a", ...lines, "z", "}", "tail"];
  assert.equal(movedLine(outer, around(...inner), 1), 1);
  assert.equal(movedLine(outer, around(...inner), 3), 7);
  assert.equal(moved(outer, around(...inner), 1, 3), 2);
  assert.equal(moved(outer, around(...inner, "m", ...inner), 1, 3), null);
});

test("an end at a line's start takes nothing of that line, and needs one to stand on", () => {
  const old = ["a", "b", "c"];
  for (const [name, next, from, want] of [
    ["a line put before it", ["a", "b", "x", "c"], at(1, 0), 0],
    ["its line changed", ["a", "b", "C"], at(1, 0), 0],
    ["moved", ["x", "a", "b", "y"], at(1, 0), 1],
    ["no line left for it", ["a", "b"], at(1, 0), null],
    ["the line before it changed", ["a", "B", "c"], at(1, 0), null],
    ["from further up", ["x", "a", "b", "y"], at(0, 1), 1],
  ]) {
    assert.equal(movedBlock(old, next, from, at(2, 0)), want, name);
    const backward = movedBlock(old, next, at(2, 0), from);
    assert.equal(backward, want, `${name}, backward`);
  }
  // A caret there is on its own line.
  assert.equal(movedBlock(old, ["a", "b", "C"], at(2, 0), at(2, 0)), null);
});

test("a text that is found is the same text, and one that stands at one place is found", () => {
  // A fixed seed, so that a failure comes again.
  let seed = 7;
  const upTo = (count) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % count;
  };
  const some = (least) =>
    Array.from({ length: least + upTo(9 - least) }, () => "abc"[upTo(3)]);
  const textOf = (lines) => lines.map((line) => `${line}\n`).join("");
  const counts = { found: 0, gone: 0, searched: 0 };
  for (let round = 0; round < 20_000; round++) {
    const [old, next] = [some(1), some(0)];
    const place = () => at(upTo(old.length), upTo(2));
    const [a, b] = [place(), place()];
    const [from, to] = comparePositions(a, b) < 0 ? [a, b] : [b, a];
    const last = to.column === 0 ? Math.max(from.line, to.line - 1) : to.line;
    const block = old.slice(from.line, last + 1);
    const places = [];
    for (let by = 0 - from.line; to.line + by < next.length; by++)
      if (block.every((line, i) => line === next[from.line + by + i]))
        places.push(by);
    const by = movedBlock(old, next, a, b);
    const told = JSON.stringify({ old, next, a, b, by, places });
    if (by !== null) {
      assert.ok(places.includes(by), told);
      const down = (place) => at(place.line + by, place.column);
      assert.equal(
        copied(textOf(next), down(a), down(b)),
        copied(textOf(old), a, b),
        told,
      );
    }
    const named = [from.line, last].map((line) => {
      const there = movedLine(old, next, line);
      return there === null ? null : there - line;
    });
    if (block.length === 1)
      assert.equal(by, places.includes(named[0]) ? named[0] : null, told);
    else if (places.length === 1) {
      assert.equal(by, places[0], told);
      if (!named.includes(by)) counts.searched++;
    }
    if (by === null) counts.gone++;
    else counts.found++;
  }
  const { found, gone, searched } = counts;
  const told = JSON.stringify(counts);
  assert.ok(found > 2_000 && gone > 2_000 && searched > 50, told);
});

test("the search for a whole text gives up among very many starts of it", () => {
  const old = ["head", "{", "return", "}", "tail"];
  const after = (count) =>
    movedBlock(
      old,
      ["head", ...Array(count).fill("{"), "return", "}", "z", "}", "tail"],
      at(1, 0),
      at(3, 1),
    );
  assert.equal(after(10_000), 9_999);
  assert.equal(after(600_000), null);
});

test("the line field takes digits and stays inside the file", () => {
  for (const [typed, count, want] of [
    ["", 235, null],
    ["0", 235, 1],
    ["1", 235, 1],
    ["235", 235, 235],
    ["236", 235, 235],
    ["abc", 235, null],
    ["1a2", 235, 12],
    ["12:34", 5_000, 12],
    [" 40:2", 5_000, 40],
    ["12:", 5_000, 12],
    ["7:1:2", 5_000, 7],
    ["1,234:5", 5_000, 1234],
    ["1,234", 5_000, 1234],
    [":12", 5_000, 12],
    ["99999999999999999999", 235, 235],
    ["007", 235, 7],
    ["5", 0, null],
  ])
    assert.equal(typedLine(typed, count), want, JSON.stringify(typed));
  assert.equal(digitsOf(" 1,234 lines"), "1234");
});

test("a version's words", () => {
  const id = "c3923d40c435babc76e203caa2a2fdc53257f12a";
  for (const [rev, want] of [
    [null, "working tree"],
    [id, "c3923d4"],
    [id.padEnd(64, "0"), "c3923d4"],
    [`${id}^{commit}`, "c3923d4"],
    [`${id}~1`, "c3923d4~1"],
    [`${id}~2`, `${id}~2`],
    ["refs/heads/x", "x"],
    ["refs/heads/feat/x", "feat/x"],
    ["refs/heads/x^{commit}", "x"],
    ["refs/remotes/o/x", "o/x"],
    ["HEAD", "HEAD"],
    ["refs/tags/v1", "refs/tags/v1"],
    ["refs/heads/", "refs/heads/"],
  ])
    assert.equal(versionLabel(rev), want, String(rev));
  assert.equal(childOfParentRev(`${id}~1`), id);
  for (const rev of [id, "HEAD~1", "~1", `${id}~2`])
    assert.equal(childOfParentRev(rev), null, rev);
});

const OPTIONS = { matchCase: true, wholeWord: false };
const drawn = (runs) => runs.map((r) => r.text).join("");
/** The segments as text, a match in brackets and the current one in braces. */
const spelled = (segments) =>
  segments
    .map(({ text, mark }) =>
      mark === "current" ? `{${text}}` : mark === "match" ? `[${text}]` : text,
    )
    .join("|");

test("a line's runs split where its matches do", () => {
  const RUNS = [
    { text: "const ", className: "hljs-keyword" },
    { text: "total", color: "var(--gd-syn-variable)", italic: true },
    { text: " = 1;" },
  ];
  const text = drawn(RUNS);
  for (const [query, current, want] of [
    ["ons", 0, "c|{ons}|t |total| = 1;"],
    ["t to", 0, "cons|{t }|{to}|tal| = 1;"],
    ["const", 5, "[const]| |total| = 1;"],
    ["1;", 0, "const |total| = |{1;}"],
    [text, 0, "{const }|{total}|{ = 1;}"],
    ["t", 1, "cons|[t]| |{t}|o|[t]|al| = 1;"],
    ["zz", -1, "const |total| = 1;"],
  ]) {
    const matches = findInLines(["", text, "t"], query, OPTIONS);
    // `current` counts over the file, and the line above holds no match.
    const segments = rowSegments(RUNS, text.length, matches, 1, current);
    assert.equal(spelled(segments), want, query);
    assert.equal(drawn(segments), text, query);
  }
});

test("a marked piece drops its run's colors and keeps its weight and slant", () => {
  const runs = [
    {
      text: "ab",
      className: "hljs-title",
      color: "red",
      italic: true,
      bold: true,
    },
  ];
  const matches = findInLines(["ab"], "b", OPTIONS);
  const [plain, marked] = rowSegments(runs, 2, matches, 0, 0);
  assert.deepEqual(plain, { ...runs[0], text: "a" });
  assert.deepEqual(marked, {
    text: "b",
    italic: true,
    bold: true,
    mark: "current",
  });
});

test("without matches a line keeps its own runs", () => {
  const runs = [{ text: "ab" }];
  assert.equal(rowSegments(runs, 2, null, 0, -1), runs);
  assert.equal(
    rowSegments(runs, 2, findInLines(["ab"], "z", OPTIONS), 0, -1),
    runs,
  );
  assert.equal(
    rowSegments(runs, 2, findInLines(["ab", "z"], "z", OPTIONS), 0, 0),
    runs,
  );
  assert.deepEqual(
    rowSegments([], 0, findInLines([""], "z", OPTIONS), 0, -1),
    [],
  );
});

test("a match over the cut is drawn up to it, and one past it not at all", () => {
  const line = "aaaXYZbbbXYZ";
  const cut = 5;
  const runs = [{ text: line.slice(0, cut) }];
  const matches = findInLines([line], "XYZ", OPTIONS);
  assert.equal(spelled(rowSegments(runs, cut, matches, 0, 0)), "aaa|{XY}");
  assert.equal(spelled(rowSegments(runs, cut, matches, 0, 1)), "aaa|[XY]");
  assert.equal(hiddenMark(matches, 0, cut, 0), "current");
  assert.equal(hiddenMark(matches, 0, cut, 1), "current");
  assert.equal(hiddenMark(matches, 0, cut, -1), "match");
  // A match that ends at the cut leaves nothing in the hidden part.
  const shown = findInLines(["XYZbbb"], "XYZ", OPTIONS);
  assert.equal(hiddenMark(shown, 0, 3, 0), null);
  // The current match is drawn, another one is hidden.
  assert.equal(
    hiddenMark(findInLines(["XYZbXYZ"], "XYZ", OPTIONS), 0, 4, 0),
    "match",
  );
  assert.equal(hiddenMark(null, 0, 3, 0), null);
  assert.equal(hiddenMark(matches, 7, cut, 0), null);
});

test("a mark beside a surrogate pair leaves the pair whole", () => {
  const face = String.fromCodePoint(0x1f600);
  const line = `a${face}b${face}`;
  const matches = findInLines([line], "b", OPTIONS);
  assert.equal(
    spelled(rowSegments([{ text: line }], line.length, matches, 0, 0)),
    `a${face}|{b}|${face}`,
  );
});

test("only the drawn matches of a line are read", () => {
  const line = "a".repeat(1_000_000);
  const matches = findInLines([line], "a", OPTIONS);
  assert.equal(matches.count, 1_000_000);
  let reads = 0;
  const starts = new Proxy(matches.starts, {
    get(target, key) {
      reads++;
      return target[key];
    },
  });
  const counted = { ...matches, starts };
  const runs = [{ text: line.slice(0, 4_000) }];
  const segments = rowSegments(runs, 4_000, counted, 0, 0);
  assert.equal(segments.length, 4_000);
  assert.ok(reads <= 4_001, `${reads} reads`);
  reads = 0;
  assert.equal(hiddenMark(counted, 0, 4_000, 0), "match");
  assert.ok(reads <= 2, `${reads} reads`);
});
