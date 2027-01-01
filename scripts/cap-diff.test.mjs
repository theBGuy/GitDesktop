// Pins the diff cap (src/features/diff/cap-diff.ts): it counts REAL lines (a
// final newline's empty segment is not one), cuts on whole hunks where it can,
// and reports which hunks stayed whole so the staging view can keep their
// actions. The imports reach straight into src/ under Node's type stripping,
// so both modules stay free of runtime imports; this suite needs no install.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  capDiffText,
  DIFF_LINE_CAP,
  DIFF_MAX_LINE_CHARS,
  DIFF_MEGA_LINE_CHARS,
  HIGHLIGHT_MAX_LINES,
  hasLineLongerThan,
  highlightCostLength,
  realLineCount,
  restsLength,
  restsText,
  STAGING_DIFF_LINE_CAP,
  shortenLine,
  shortenLongLines,
  stagingContentMaxLines,
} from "../src/features/diff/cap-diff.ts";
import { parseHunks } from "../src/lib/git/hunks.ts";

const HEADER = [
  "diff --git a/f.ts b/f.ts",
  "index 1111111..2222222 100644",
  "--- a/f.ts",
  "+++ b/f.ts",
];

/** One hunk of `bodyLen` added lines, numbered from `start`. */
function hunk(start, bodyLen) {
  const body = Array.from({ length: bodyLen }, (_, k) => `+line ${start + k}`);
  return [`@@ -${start},0 +${start},${bodyLen} @@`, ...body];
}

/** A diff of the given hunk body sizes; real lines = 4 + sum(1 + size). */
function diff(sizes, trailingNewline) {
  const lines = [...HEADER];
  let start = 1;
  for (const size of sizes) {
    lines.push(...hunk(start, size));
    start += size + 10;
  }
  return lines.join("\n") + (trailingNewline ? "\n" : "");
}

test("realLineCount excludes the final newline's empty segment", () => {
  assert.equal(realLineCount(""), 0);
  assert.equal(realLineCount("a"), 1);
  assert.equal(realLineCount("a\n"), 1);
  assert.equal(realLineCount("a\nb"), 2);
  assert.equal(realLineCount("a\nb\n"), 2);
  assert.equal(realLineCount("\n"), 1);
  assert.equal(realLineCount("a\n\n"), 2);
});

for (const cap of [STAGING_DIFF_LINE_CAP, DIFF_LINE_CAP]) {
  for (const nl of [false, true]) {
    const tag = `cap ${cap}, ${nl ? "with" : "without"} trailing newline`;

    test(`${tag}: exactly cap real lines, one hunk, is uncapped`, () => {
      // 4 header + 1 @@ + body = cap
      const text = diff([cap - 5], nl);
      assert.equal(realLineCount(text), cap);
      const r = capDiffText(text, cap);
      assert.equal(r.text, text);
      assert.equal(r.hidden, 0);
      assert.equal(r.wholeHunks, 1);
      assert.equal(r.cutHunk, false);
    });

    test(`${tag}: exactly cap real lines, two hunks, is uncapped`, () => {
      const first = Math.floor((cap - 6) / 2);
      const text = diff([first, cap - 6 - first], nl);
      assert.equal(realLineCount(text), cap);
      const r = capDiffText(text, cap);
      assert.equal(r.text, text);
      assert.equal(r.hidden, 0);
      assert.equal(r.wholeHunks, 2);
      assert.equal(r.cutHunk, false);
    });

    test(`${tag}: cap + 1 real lines, one hunk, cuts it with 1 hidden`, () => {
      const text = diff([cap - 4], nl);
      assert.equal(realLineCount(text), cap + 1);
      const r = capDiffText(text, cap);
      assert.equal(r.hidden, 1);
      assert.equal(r.wholeHunks, 0);
      assert.equal(r.cutHunk, true);
      assert.equal(realLineCount(r.text), cap);
    });

    test(`${tag}: cap + 1 real lines, two hunks, hides the last whole`, () => {
      const first = Math.floor((cap - 6) / 2);
      const second = cap - 5 - first;
      const text = diff([first, second], nl);
      assert.equal(realLineCount(text), cap + 1);
      const r = capDiffText(text, cap);
      assert.equal(r.hidden, second + 1);
      assert.equal(r.wholeHunks, 1);
      assert.equal(r.cutHunk, false);
      assert.equal(realLineCount(r.text) + r.hidden, realLineCount(text));
    });

    test(`${tag}: hunks filling the cap exactly all stay whole`, () => {
      const first = Math.floor((cap - 6) / 2);
      const text = diff([first, cap - 6 - first, 10], nl);
      const r = capDiffText(text, cap);
      assert.equal(r.wholeHunks, 2);
      assert.equal(r.cutHunk, false);
      assert.equal(r.hidden, 11);
      assert.equal(realLineCount(r.text), cap);
    });
  }
}

test("a boundary cut keeps whole hunks byte-identical to the full parse", () => {
  const text = diff([300, 300, 300, 300, 300], true);
  const r = capDiffText(text, STAGING_DIFF_LINE_CAP);
  assert.equal(r.cutHunk, false);
  assert.equal(r.wholeHunks, 3);
  assert.equal(r.hidden, 2 * 301);
  const full = parseHunks(text).hunks;
  const capped = parseHunks(r.text).hunks;
  assert.equal(capped.length, r.wholeHunks);
  for (let i = 0; i < r.wholeHunks; i++) {
    assert.equal(capped[i].text, full[i].text, `hunk ${i}`);
  }
});

test("a 5000-line many-hunk diff cuts between hunks", () => {
  const text = diff(
    Array.from({ length: 50 }, () => 99),
    true,
  );
  assert.equal(realLineCount(text), 5004);
  const r = capDiffText(text, STAGING_DIFF_LINE_CAP);
  assert.equal(r.cutHunk, false);
  assert.equal(r.wholeHunks, 9);
  assert.equal(r.hidden, 5004 - (4 + 9 * 100));
});

test("an oversized first hunk is cut mid-body with its header rewritten", () => {
  const text = [
    ...HEADER,
    "@@ -10,1500 +10,1500 @@ fn ctx()",
    ...Array.from({ length: 1500 }, (_, k) =>
      k % 3 === 0 ? `-old ${k}` : k % 3 === 1 ? `+new ${k}` : ` ctx ${k}`,
    ),
    "\\ No newline at end of file",
    "",
  ].join("\n");
  const r = capDiffText(text, STAGING_DIFF_LINE_CAP);
  assert.equal(r.cutHunk, true);
  assert.equal(r.wholeHunks, 0);
  assert.equal(r.hidden, 4 + 1 + 1501 - STAGING_DIFF_LINE_CAP);
  const lines = r.text.split("\n");
  assert.equal(lines.length, STAGING_DIFF_LINE_CAP);
  const body = lines.slice(5);
  let oldCount = 0;
  let newCount = 0;
  for (const l of body) {
    if (l[0] === "+") newCount++;
    else if (l[0] === "-") oldCount++;
    else {
      oldCount++;
      newCount++;
    }
  }
  assert.equal(lines[4], `@@ -10,${oldCount} +10,${newCount} @@ fn ctx()`);
});

test("wholeHunks is the full hunk count whenever nothing is hidden", () => {
  assert.equal(capDiffText(diff([3, 4, 5], true), 1000).wholeHunks, 3);
  assert.equal(capDiffText(diff([3, 4, 5], false), 1000).wholeHunks, 3);
  assert.equal(capDiffText("", 1000).wholeHunks, 0);
  // A line starting `@@` mid-text counts; one that merely contains it doesn't.
  assert.equal(capDiffText("x @@ y\n@@ -1 +1 @@\n+a", 1000).wholeHunks, 1);
});

test("text with no @@ lines slices raw and reports no hunks", () => {
  const text = `${Array.from({ length: 250 }, (_, k) => `Binary ${k}`).join("\n")}\n`;
  const r = capDiffText(text, DIFF_LINE_CAP);
  assert.equal(r.hidden, 50);
  assert.equal(r.wholeHunks, 0);
  assert.equal(r.cutHunk, false);
  assert.equal(r.text.split("\n").length, DIFF_LINE_CAP);
  const fits = capDiffText("Binary files differ\n", DIFF_LINE_CAP);
  assert.deepEqual(fits, {
    text: "Binary files differ\n",
    hidden: 0,
    wholeHunks: 0,
    cutHunk: false,
  });
});

test("staging content eligibility tracks the cap, then the highlight gate", () => {
  assert.equal(STAGING_DIFF_LINE_CAP, 1000);
  assert.equal(HIGHLIGHT_MAX_LINES, 2000);
  assert.equal(stagingContentMaxLines(false), STAGING_DIFF_LINE_CAP);
  assert.equal(stagingContentMaxLines(true), HIGHLIGHT_MAX_LINES);
});

test("highlightCostLength counts both whole files in content mode", () => {
  assert.equal(highlightCostLength(500), 500);
  assert.equal(highlightCostLength(500, null), 500);
  assert.equal(
    highlightCostLength(500, { old: "a".repeat(90), new: "b".repeat(100) }),
    500,
  );
  assert.equal(
    highlightCostLength(500, { old: "a".repeat(400), new: "b".repeat(300) }),
    700,
  );
  assert.equal(highlightCostLength(10, { old: null, new: "b".repeat(30) }), 30);
});

test("shortenLine cuts only past the cap and counts what it left out", () => {
  assert.deepEqual(shortenLine("", 4), { text: "", hidden: 0 });
  assert.deepEqual(shortenLine("abcd", 4), { text: "abcd", hidden: 0 });
  assert.deepEqual(shortenLine("abcde", 4), { text: "abcd", hidden: 1 });
});

test("shortenLine never leaves half an emoji at the cut", () => {
  const emoji = String.fromCodePoint(0x1f600);
  // Across the cut: the whole emoji goes, and both its units count.
  assert.deepEqual(shortenLine(`abc${emoji}d`, 4), { text: "abc", hidden: 3 });
  // Ending at the cut: it stays whole.
  assert.deepEqual(shortenLine(`ab${emoji}d`, 4), {
    text: `ab${emoji}`,
    hidden: 1,
  });
});

test("shortenLongLines cuts each long line and keeps the line count", () => {
  const emoji = String.fromCodePoint(0x1f600);
  assert.deepEqual(shortenLongLines(`+ab\n+abcd\n+ab${emoji}\n`, 4), {
    text: "+ab\n+abc\n+ab\n",
    shortened: 2,
    nearChange: 0,
    cutLines: [
      // Not cut, but it reads like the line the emoji was cut off.
      { marker: "+", head: "", kept: "ab", rest: "" },
      { marker: "+", head: "", kept: "abc", rest: "d" },
      { marker: "+", head: "", kept: "ab", rest: emoji },
    ],
  });
  assert.deepEqual(shortenLongLines("+ab\n", 4), {
    text: "+ab\n",
    shortened: 0,
    nearChange: 0,
    cutLines: [],
  });
});

test("a cut line keeps its marker, its drawn text and its rest", () => {
  const cap = DIFF_MAX_LINE_CHARS;
  const long = "ab, ".repeat(1500);
  const { text, cutLines } = shortenLongLines(
    ["@@ -1,2 +1,2 @@", `+${long}`, `-${long}x`, ` ${long}y`, " z"].join("\n"),
    cap,
  );
  assert.deepEqual(
    cutLines.map(({ marker }) => marker),
    ["+", "-", " "],
  );
  cutLines.forEach(({ marker, head, kept, rest }, i) => {
    assert.equal(head, "");
    assert.ok(text.split("\n")[i + 1] === marker + kept);
    assert.ok(kept + rest === long + ["", "x", "y"][i]);
  });
  const rest = long.slice(cap - 1);
  assert.ok(restsText(cutLines) === `${rest}\n${rest}x\n${rest}y`);
  assert.equal(restsLength(cutLines), 3 * rest.length + 2);
  assert.equal(restsLength([]), 0);
});

/** As long as a line is drawn, and the same in every line below. */
const SAME = "ab, ".repeat(1000).slice(0, DIFF_MAX_LINE_CHARS - 1);

/** What is drawn of `lines` in one hunk, and the rest of the answer. */
const shorten = (...lines) => {
  const short = shortenLongLines(
    ["@@ -1,9 +1,9 @@", ...lines].join("\n"),
    DIFF_MAX_LINE_CHARS,
  );
  const drawn = short.text.split("\n").slice(1);
  assert.equal(drawn.length, lines.length);
  return { ...short, drawn };
};

/** `line` with its marker, from 200 characters before `at` on, which counts
 *  without the marker. */
const near = (line, at) =>
  line[0] + line.slice(at - 199, at - 199 + DIFF_MAX_LINE_CHARS - 1);

test("a pair that differs past the cut is drawn from near its change", () => {
  const middle = "c; ".repeat(2000);
  const end = "d. ".repeat(3000);
  const lines = [
    `-${SAME}${middle}old${end}`,
    `+${SAME}${middle}new${end}`,
    " z",
  ];
  const at = SAME.length + middle.length;
  const { drawn, shortened, nearChange, cutLines } = shorten(...lines);
  assert.deepEqual([shortened, nearChange], [2, 2]);
  assert.ok(drawn[0] === near(lines[0], at));
  assert.ok(drawn[1] === near(lines[1], at));
  assert.ok(drawn[0].length === DIFF_MAX_LINE_CHARS && drawn[2] === " z");
  assert.ok(drawn[0].slice(201, 204) === "old");
  // What an engine reads beside the drawn text.
  const left = (i) => lines[i].length - drawn[i].length;
  assert.equal(restsLength(cutLines), left(0) + left(1));
  cutLines.forEach(({ marker, head, kept, rest }, i) => {
    assert.ok(marker + kept === drawn[i]);
    assert.ok(marker + head + kept + rest === lines[i]);
  });
});

test("the place of the difference decides whether a pair moves", () => {
  const long = "e".repeat(300);
  // The last character that is drawn anyway.
  const before = shorten(
    `-${SAME.slice(0, -1)}1${long}`,
    `+${SAME.slice(0, -1)}2${long}`,
  );
  assert.equal(before.nearChange, 0);
  assert.ok(before.drawn[0].endsWith("1") && before.drawn[1].endsWith("2"));
  // The first one that isn't, and a later one.
  for (const gap of ["", "f", long]) {
    const lines = [`-${SAME}${gap}1${long}`, `+${SAME}${gap}2${long}`];
    const at = SAME.length + gap.length;
    const { drawn, nearChange } = shorten(...lines);
    assert.equal(nearChange, 2);
    assert.ok(drawn.every((line, i) => line === near(lines[i], at)));
    assert.deepEqual(
      drawn.map((line) => line[201]),
      ["1", "2"],
    );
  }
});

test("where one line ends and the other goes on is a difference", () => {
  const lead = SAME.slice(-200);
  // The shorter one is exactly as long as what is drawn of it, and is cut too.
  const grown = shorten(`-${SAME}`, `+${SAME}xy`);
  assert.deepEqual(grown.drawn, [`-${lead}`, `+${lead}xy`]);
  assert.deepEqual([grown.shortened, grown.nearChange], [2, 2]);
  // The same the other way round, and with both of them longer.
  assert.deepEqual(shorten(`-${SAME}xy`, `+${SAME}x`).drawn, [
    `-${SAME.slice(-199)}xy`,
    `+${SAME.slice(-199)}x`,
  ]);
  // Only a carriage return more.
  assert.deepEqual(shorten(`-${SAME}x`, `+${SAME}x\r`).drawn, [
    `-${SAME.slice(-199)}x`,
    `+${SAME.slice(-199)}x\r`,
  ]);
  // Shorter than what is drawn of the other: a cut at the end shows that already.
  assert.equal(shorten(`-${SAME.slice(1)}`, `+${SAME}xy`).nearChange, 0);
});

test("lines pair off in order, and only within their change block", () => {
  const line = (marker, name) => `${marker}${SAME}, ${name}`;
  const names = (lines) =>
    shorten(...lines).drawn.map((text) =>
      text.length === DIFF_MAX_LINE_CHARS ? "start" : text.slice(201),
    );
  const A = ["-", "a"];
  const rows = [
    // Two pairs with the same start.
    [
      [A, ["-", "b"], ["+", "c"], ["+", "d"]],
      ["a", "b", "c", "d"],
    ],
    // Unequal blocks: what has no partner is cut at its end.
    [
      [A, ["-", "b"], ["+", "c"]],
      ["a", "start", "c"],
    ],
    [
      [A, ["+", "b"], ["+", "c"]],
      ["a", "b", "start"],
    ],
    // Equal lines have no change to show, and take no other line's partner.
    [
      [A, ["+", "a"]],
      ["start", "start"],
    ],
    [
      [A, ["-", "b"], ["+", "a"], ["+", "c"]],
      ["start", "b", "start", "c"],
    ],
  ];
  for (const [lines, want] of rows)
    assert.deepEqual(names(lines.map(([m, n]) => line(m, n))), want);
  const [removed, added] = [line("-", "a"), line("+", "b")];
  const moved = (...lines) => shorten(...lines).nearChange;
  const noNewline = `${String.fromCharCode(92)} No newline at end of file`;
  assert.equal(moved(removed, "-x", "+y", added), 2);
  assert.equal(moved(removed, noNewline, added, noNewline), 2);
  for (const between of [" z", "", "@@ -20,1 +20,1 @@"])
    assert.equal(moved(removed, between, added), 0);
  assert.equal(moved(added, removed), 0);
  assert.equal(moved(removed, "+y", "-x", added), 0);
  // The same line, its newline gone.
  assert.equal(moved(removed, `+${removed.slice(1)}`, noNewline), 0);
});

test("a line whose partner the cap hides is cut at its end", () => {
  const hunk = ["@@ -1,2 +1,2 @@", "-a", `-${SAME}1`, "+b", `+${SAME}2`];
  const shown = (maxLines) =>
    shortenLongLines(
      capDiffText(hunk.join("\n"), maxLines).text,
      DIFF_MAX_LINE_CHARS,
    );
  assert.equal(shown(5).nearChange, 2);
  const { text, shortened, nearChange } = shown(4);
  assert.deepEqual([shortened, nearChange], [1, 0]);
  assert.ok(text.split("\n")[2] === `-${SAME}`);
});

test("a cut near a change never leaves half an emoji", () => {
  const emoji = String.fromCodePoint(0x1f600);
  const lines = (lead, tail) => [
    `-${SAME}${lead}1${tail}`,
    `+${SAME}${lead}2${tail}`,
  ];
  // 200 characters before the change is the second half of one: it stays whole.
  const start = shorten(...lines(`${emoji}${"g".repeat(199)}`, "h"));
  assert.deepEqual(start.drawn, [
    `-${emoji}${"g".repeat(199)}1h`,
    `+${emoji}${"g".repeat(199)}2h`,
  ]);
  // One unit later, and it is left out whole.
  const after = shorten(...lines(`${emoji}${"g".repeat(200)}`, "h"));
  assert.ok(after.drawn[0] === `-${"g".repeat(200)}1h`);
  // Across the other end.
  const fill = "h".repeat(DIFF_MAX_LINE_CHARS - 1 - 201 - 1);
  const end = shorten(...lines("g".repeat(200), `${fill}${emoji}i`));
  assert.ok(end.drawn[0] === `-${"g".repeat(200)}1${fill}`);
  assert.equal(end.cutLines[0].rest, `${emoji}i`);
  // The change can be in an emoji's second half.
  const other = String.fromCodePoint(0x1f601);
  const inside = shorten(`-${SAME}${emoji}`, `+${SAME}${other}`);
  for (const [i, last] of [emoji, other].entries())
    assert.ok(inside.drawn[i].endsWith(last) && inside.drawn[i].isWellFormed());
});

test("an uncut line that reads like one drawn from near its change is listed", () => {
  const lead = SAME.slice(-200);
  const { cutLines, shortened } = shorten(
    ` ${lead}x`,
    `+${lead}y`,
    " z",
    `-${SAME}x`,
    `+${SAME}y`,
    `-${lead}x`,
  );
  assert.equal(shortened, 2);
  assert.deepEqual(
    cutLines.map(({ marker, head, kept }) => [marker, head !== "", kept]),
    [
      [" ", false, `${lead}x`],
      ["+", false, `${lead}y`],
      ["-", true, `${lead}x`],
      ["+", true, `${lead}y`],
      ["-", false, `${lead}x`],
    ],
  );
});

test("the lines in front of the first hunk are cut, and never listed", () => {
  const long = `${SAME}x`;
  const { text, shortened, cutLines } = shortenLongLines(
    [`--- ${long}`, "+++ b/x", "@@ -1,1 +1,1 @@", `+${long}`].join("\n"),
    DIFF_MAX_LINE_CHARS,
  );
  assert.equal(shortened, 2);
  assert.ok(text.startsWith(`--- ${SAME.slice(0, -3)}\n`));
  assert.deepEqual(
    cutLines.map(({ marker, rest }) => [marker, rest]),
    [["+", "x"]],
  );
});

test("the text of the rests tells two diffs with the same drawn lines apart", () => {
  const same = (one, two) => {
    const [a, b] = [shorten(...one), shorten(...two)];
    assert.ok(a.text === b.text && a.nearChange === b.nearChange);
    return restsText(a.cutLines) === restsText(b.cutLines);
  };
  const pair = (start, [before, after]) => [
    `-${start}${before}`,
    `+${start}${after}`,
  ];
  assert.equal(same(pair(SAME, "xy"), pair(SAME, "xy")), true);
  // Only what is left out in front of the change differs.
  assert.equal(same(pair(SAME, "xy"), pair(`/* ${SAME}`, "xy")), false);
  // The same head, on one pair or on the other.
  const short = SAME.slice(-200);
  assert.equal(
    same(
      [...pair(SAME, "xy"), " z", ...pair(short, "vw")],
      [...pair(short, "xy"), " z", ...pair(SAME, "vw")],
    ),
    false,
  );
});

/** The rest of a line that goes on with `tail` past the cut. */
const restOf = (tail) => {
  const head = "-".repeat(DIFF_MAX_LINE_CHARS - 1);
  const { text, cutLines } = shortenLongLines(
    `+${head}${tail}`,
    DIFF_MAX_LINE_CHARS,
  );
  assert.ok(text === `+${head}` && cutLines[0].kept === head);
  return cutLines[0].rest;
};

test("a run of one character keeps its count by twelve", () => {
  const same = (char, count) => restOf(`"${char.repeat(count)}"`);
  const emoji = String.fromCodePoint(0x1f600);
  for (const char of ["_", " ", "\t", "-", "=", "'", "/", ".", emoji]) {
    assert.equal(same(char, 256), `"${char.repeat(256)}"`);
    for (const [count, kept] of [
      [257, 65],
      [258, 66],
      [259, 67],
      [261, 69],
      [264, 60],
    ])
      assert.equal(same(char, count), `"${char.repeat(kept)}"`, `${count}`);
  }
  assert.equal(restOf(`x${'"'.repeat(261)}`), `x${'"'.repeat(69)}`);
  // Two characters by turns are no such run, and brackets have to match.
  const turns = "-=".repeat(300);
  assert.equal(restOf(turns), turns);
  for (const char of "()[]{}<>")
    assert.equal(restOf(char.repeat(999)), char.repeat(999));
  // Between two letters it belongs to the name or to the words.
  const [name, blanks] = ["_".repeat(31), " ".repeat(31)];
  assert.equal(
    restOf(`a${"_".repeat(300)}b${" ".repeat(1200)}c`),
    `a${name}0${name}b${blanks}0${blanks}c`,
  );
});

test("a rest's long data and names keep their two ends", () => {
  const a = "a".repeat(32);
  const b = "b".repeat(32);
  const c = "c".repeat(192);
  // 256 characters stay, 257 don't.
  assert.equal(restOf(`${a}${c}${b}`), `${a}${c}${b}`);
  assert.equal(restOf(`${a}${c}c${b}`), `${a}0${b}`);
  // An odd number of dropped marks that come in pairs stays odd.
  for (const [dropped, middle] of [
    [`+${c}-${c}`, "0"],
    [`/${c}`, "0/0"],
    [`/${c}/`, "0"],
    [`/${c}/d+e/`, "0/0"],
    [`_${c}`, "0_0"],
    [`_${c}_`, "0"],
    // Underscores in a row join a name too.
    [`__${c}`, "0"],
    [`_${c}__`, "0_0"],
    [`${c}$`, "0$0"],
    [`$${c}$`, "0"],
    [`$${c}_d/e`, "0/0_0$0"],
  ])
    assert.equal(restOf(`${a}${dropped}${b}`), `${a}${middle}${b}`, dropped);
  // Anything else between two words ends the run.
  const half = "h".repeat(200);
  for (const mark of ["//", "/*", "*/", "=", ".", "--", "++", '"', " ", " / "])
    assert.equal(restOf(`${half}${mark}${half}`), `${half}${mark}${half}`);
});

test("no rest holds half of a character", () => {
  const wide = String.fromCodePoint(0x20000);
  const emoji = String.fromCodePoint(0x1f600);
  for (const [text, isShorter] of [
    [`a${wide.repeat(200)}`, false],
    [`${wide.repeat(200)}a`, false],
    [`${wide}${"a".repeat(300)}${wide}`, true],
    [`a${emoji.repeat(300)}a`, true],
  ]) {
    const rest = restOf(text);
    assert.equal(rest.length < text.length, isShorter);
    assert.ok(rest.isWellFormed());
  }
});

test("a rest's image data keeps its two ends and a comment's mark", () => {
  // `mark` after every 98 characters, and a letter at the end.
  const data = (mark, length) =>
    `${("c".repeat(98) + mark).repeat(200).slice(0, length - 1)}x`;
  const c = "c".repeat(32);
  for (const [mark, middle] of [
    ["//", "0//0"],
    ["+/", "0/0"],
    ["++", "0"],
  ]) {
    // A rest of 16,000 characters is colored as it is.
    assert.ok(restOf(data(mark, 16_000)) === data(mark, 16_000));
    const text = data(mark, 16_001);
    assert.equal(restOf(text), `${c}${middle}${text.slice(-32)}`);
  }
  // One more slash makes their number odd.
  const odd = data("//", 16_001).replace("ccc//", "c/c//");
  assert.equal(restOf(odd), `${c}0/0//0${odd.slice(-32)}`);
  // A comment's mark that an end cuts in two.
  const cut = `${c.slice(1)}//${"c".repeat(15_968)}`;
  assert.equal(restOf(cut), `${c.slice(1)}/0/0//0${c}`);
  // Without a doubled mark it is shortened as a name is.
  const single = data("/c", 16_001);
  assert.equal(restOf(single), `${c}0/0${single.slice(-32)}`);
  // Any other character ends it.
  const long = data("//", 16_001);
  const short = data("//", 600);
  assert.equal(
    restOf(`${long}=${short}`),
    `${c}0//0${long.slice(-32)}=${short}`,
  );
});

test("an embedded image of any size keeps a short rest", () => {
  const letters =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let seed = 7;
  const image = Array.from({ length: 1_000_000 }, () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return letters[seed >>> 26];
  }).join("");
  for (const mark of ["//", "+/", "/+", "++"]) assert.ok(image.includes(mark));
  assert.ok(restOf(`"${image}==", b`).length < 200);
});

test("a rest's bare words stay until their run is very long", () => {
  const words = (length) => "class asm do ".repeat(200).slice(0, length - 1);
  // The leading mark keeps the run apart from what is drawn.
  assert.equal(restOf(`;${words(1000)}x`), `;${words(1000)}x`);
  const long = `${words(1001)}x`;
  assert.equal(
    restOf(`;${long};`),
    `;${long.slice(0, 32)}0${long.slice(-32)};`,
  );
  // A slash ends a run of words, and so does any other mark.
  const two = `${words(600)}x/${words(600)}x`;
  assert.equal(restOf(`;${two}`), `;${two}`);
});

test("the drawn text is never shortened", () => {
  const word = "aB3+/x".repeat(2000);
  const { text, cutLines } = shortenLongLines(`+${word}`, DIFF_MAX_LINE_CHARS);
  assert.ok(text === `+${word.slice(0, DIFF_MAX_LINE_CHARS - 1)}`);
  assert.ok(cutLines[0].kept === text.slice(1));
});

test("a text gets all of its rests or none", () => {
  const cap = DIFF_MAX_LINE_CHARS;
  const limit = DIFF_MEGA_LINE_CHARS - cap;
  const restsOf = (...lengths) => {
    const lines = lengths.map(
      (n) => `+${"a,".repeat(20_000).slice(0, cap - 1 + n)}`,
    );
    const short = shortenLongLines(lines.join("\n"), cap);
    assert.equal(short.shortened, lengths.length);
    return short.cutLines.map(({ rest }) => rest.length);
  };
  assert.deepEqual(restsOf(limit, 1), [limit, 1]);
  assert.deepEqual(restsOf(1, limit + 1, 1), []);
  // 64,000 in all.
  const four = new Array(4).fill(limit);
  assert.deepEqual(restsOf(...four), four);
  assert.deepEqual(restsOf(...four, 1), []);
});

test("a pair's heads count toward the limits of the rests", () => {
  const filler = "a,".repeat(40_000);
  /** A pair's list, with `head` characters in front of what is drawn of it and
   *  `behind` after its change. */
  const pair = (head, behind) => {
    const lines = ["1", "2"].map(
      (n) => filler.slice(0, head + 200) + n + filler.slice(0, behind),
    );
    const { cutLines, nearChange } = shorten(`-${lines[0]}`, `+${lines[1]}`);
    assert.equal(nearChange, 2);
    return cutLines.map(({ head, rest }) => [head.length, rest.length]);
  };
  // What is drawn to the cap, the marker in it, leaves 16,000 for both.
  const shown = DIFF_MAX_LINE_CHARS - 1 - 201;
  assert.deepEqual(pair(10_000, shown + 6000), [
    [10_000, 6000],
    [10_000, 6000],
  ]);
  assert.deepEqual(pair(10_000, shown + 6001), []);
  // A line drawn to its end leaves what that doesn't take: 20,000 in all.
  const most = DIFF_MEGA_LINE_CHARS - 1 - 201;
  assert.deepEqual(pair(most, 0), [
    [most, 0],
    [most, 0],
  ]);
  assert.deepEqual(pair(most + 1, 0), []);
  // The same beside an emoji at the cut, which leaves one character undrawn.
  const emoji = String.fromCodePoint(0x1f600);
  const beside = (rest) => {
    const before = filler.slice(0, 10_200);
    const behind = `${filler.slice(0, shown - 1)}${emoji}${filler.slice(0, rest - 2)}`;
    const lines = [`-${before}1${behind}`, `+${before}2${behind}`];
    const { drawn, cutLines } = shorten(...lines);
    assert.equal(drawn[0].length, DIFF_MAX_LINE_CHARS - 1);
    return [lines[0].length, cutLines.length];
  };
  assert.deepEqual(beside(6001), [DIFF_MEGA_LINE_CHARS, 2]);
  assert.deepEqual(beside(6002), [DIFF_MEGA_LINE_CHARS + 1, 0]);
});

test("a line with a head counts toward the 64,000 as if cut at its end", () => {
  const filler = "a,".repeat(40_000);
  /** Pairs that change at their end, each with `rests` characters past the cut. */
  const listed = (rests, end = "") => {
    const lines = rests.flatMap((rest, i) => {
      const same = filler.slice(0, DIFF_MAX_LINE_CHARS - 2 + rest);
      const last = i === 0 ? end : "";
      return [`-${same}1`, `+${same}2${last}`, " z"];
    });
    const { nearChange, cutLines } = shorten(...lines);
    assert.equal(nearChange, 2 * rests.length);
    return cutLines.length;
  };
  // Twice 32,000, and one character more.
  assert.equal(listed([10_667, 10_667, 10_666]), 6);
  assert.equal(listed([10_667, 10_667, 10_666], "3"), 0);
  // Image data past the cut, with the change inside: all in front of the data is
  // read, and only the shortened data counts.
  const plain = "1, ".repeat(1333);
  const rows = Array.from({ length: 8 }, (_, i) => {
    const row = (mark) =>
      `${plain}"${"Q7".repeat(3000)}${mark}${"Q7".repeat(3000)}", ${i}`;
    return [`-${row("-")}`, `+${row("+")}`, " z"];
  });
  const { nearChange, cutLines } = shorten(...rows.flat());
  assert.deepEqual([nearChange, cutLines.length], [16, 16]);
  assert.ok(restsLength(cutLines) > 64_000);
});

test("where rows swap places, one of them is cut at its end to show it", () => {
  // Two starts, and one ending that is longer than what is drawn near a change.
  const [P, Q] = ["p, ", "q, "].map(
    (start) => start.repeat(1500) + "ab, ".repeat(60),
  );
  const near = (...lines) => shorten(...lines).nearChange;
  const swap = [`-${P}1`, `-${Q}2`, `+${Q}1`, `+${P}2`];
  const { drawn, nearChange } = shorten(...swap);
  // One pair from its beginning shows that they swapped, the other its change.
  assert.equal(nearChange, 2);
  assert.deepEqual(
    drawn.map((line) => line[1]),
    ["p", "a", "a", "p"],
  );
  // Values that swap, in rows that stay, are a change near the end, also where a
  // row above them is gone.
  const values = [`-${P}0`, `-${Q}1`, `+${P}1`, `+${Q}0`];
  assert.equal(near(...values), 4);
  assert.equal(near("-x", ...values), 4);
  // Each block is judged alone.
  assert.equal(near(...swap, " z", `-${P}1`, `+${P}2`), 4);
  assert.equal(near(`-${P}1`, `+${P}2`, " z", ...swap), 4);
  // A short row that reads like the other one's end, which alone is drawn.
  const end = P.slice(-200);
  const short = [`-${P}1`, `-${end}2`, `+${end}1`, `+${P}2`];
  assert.equal(near(...short), 0);
  // Another line of the block changes nothing, wherever it is.
  const [removed, added] = [short.slice(0, 2), short.slice(2)];
  for (const lines of [
    [...removed, "+x", ...added],
    [...removed, "-x", ...added, "+y"],
    ["-x", ...removed, "+y", ...added],
  ]) {
    const block = shorten(...lines);
    assert.equal(block.nearChange, 0);
    const long = block.drawn.filter((line) => line.startsWith("p, ", 1));
    assert.ok(long.every((line) => line.length === DIFF_MAX_LINE_CHARS));
    assert.equal(long.length, 2);
  }
  // Nor does a blank line that one side has more.
  for (const blank of ["+", "-", "+\r", "+  "])
    assert.equal(near(...short.slice(0, 2), blank, ...short.slice(2)), 0);
  // A pair that nothing reads like keeps its places beside a swap.
  const R = "r, ".repeat(1500) + "cd, ".repeat(60);
  const beside = shorten(
    ...[`-${P}1`, `-${Q}2`, `-${R}3`, `+${Q}1`, `+${P}2`, `+${R}4`],
  );
  assert.equal(beside.nearChange, 4);
  assert.deepEqual(
    beside.drawn.map((line) => line[1]),
    ["p", "a", "c", "a", "p", "c"],
  );
  // Rows that changed places with the same change in both look like rows that
  // stay, unless their ends tell them apart.
  assert.equal(near(`-${P}1`, `-${Q}1`, `+${Q}2`, `+${P}2`), 2);
  assert.equal(near(`-${P}1`, `-${R}1`, `+${R}2`, `+${P}2`), 4);
  // Also where each of them reads like a row of its own side.
  const ends = [`-${end}1`, `-${R.slice(-200)}3`];
  assert.equal(near(...ends, `-${P}1`, `-${R}3`, `+${R}4`, `+${P}2`), 4);
  // The short row added alone reads like the old line, and hides nothing.
  assert.equal(near(`-${P}1`, `+${end}1`, `+${P}2`), 2);
  // Nor do two that stand the other way round.
  assert.equal(near(`-${P}1`, `-${end}2`, `+${P}2`, `+${end}1`), 2);
  // Two rows of zeros read alike, and the change is in the other one.
  const zeros = "0,".repeat(8000);
  const changed = `${zeros.slice(0, 6000)}1${zeros.slice(6001)}`;
  assert.equal(
    near(`-a,${zeros}`, `+a,${changed}`, `+${zeros.slice(0, 8000)}`),
    2,
  );
  // A pair that is blank where it is drawn is still a pair.
  const blanks = (text, count) => text + " ".repeat(count);
  for (const [was, now] of [
    [blanks(P, 250), `${blanks(P, 250)}\r`],
    [blanks(P, 250), `${blanks(P, 249)}\t`],
    [blanks("let a = 1;", 5000), blanks("let a = 1;", 5100)],
  ])
    assert.equal(near(`-${was}`, `+${now}`), 2);
  // Records of a fixed width, padded with blanks, each with a value more.
  const record = (id, value = "") =>
    `REC${id}`.padEnd(5000).concat(value).padEnd(6000);
  const [one, two] = [record(1), record(2)];
  assert.equal(
    near(`-${one}`, `-${two}`, `+${record(1, "A")}`, `+${record(2, "B")}`),
    4,
  );
  // Blanks are all that is drawn of a row near its end: it reads like a blank one.
  const [T, W] = [blanks(P, 200), blanks("", 200)];
  assert.equal(near(`-${T}`, `-${W}X`, `+${W}`, `+${T}X`), 0);
  // And where only the blank rows show the swap.
  const [t, w] = [blanks("qrstuvwxyzqrst", 6), blanks("", 6)];
  const rows = [`-${t}\t`, `-${w}`, `+${w}\t`, `+${t}`].join("\n");
  assert.equal(shortenLongLines(rows, 12).nearChange, 0);
  // Two rows that read blank swap too, whatever blanks they end in.
  const [T2, Q2] = [blanks(P, 200), blanks(Q, 200)];
  assert.equal(near(`-${T2}`, `-${Q2} `, `+${Q2}\t`, `+${T2}\r`), 2);
  // A carriage return inside a row and blanks behind its text don't show.
  const inner = `${end.slice(0, 100)}\r${end.slice(100)}`;
  assert.equal(near(`-${P}1`, `-${inner}2`, `+${inner}1`, `+${P}2`), 0);
  assert.equal(near(`-${P}1`, `-${end}2 `, `+${end}1 `, `+${P}2`), 0);
  // A row that is cut at its end again can be what another pair's line reads like.
  const [S, V, Z] = ["abcdefghijk", "qrstuvwxyzq", "zyxwvutsrqpo"];
  const again = [
    ...[`${Z}${V}`, `${Z}qrstuv2`, `${V}r${S}`].map((row) => `-${row}`),
    ...[`${V}rabcdef2`, `${Z}qrstuv2`, S].map((row) => `+${row}`),
  ].join("\n");
  assert.equal(shortenLongLines(again, 12).nearChange, 0);
});

test("a move beside other edits takes no more places back than it has to", () => {
  const near = (...lines) => shorten(...lines).nearChange;
  // Rows that move on by one place: the last one is short and has no pair.
  const end = "x".repeat(200);
  const [P, Q, R] = ["p", "q", "r"].map((char) => char.repeat(4000) + end);
  const three = [`-${P}1`, `-${Q}2`, `-${end}3`];
  const moved = [`+${end}1`, `+${P}2`, `+${Q}3`];
  assert.equal(near(...three, "-before", ...moved, "+after"), 2);
  const four = [`-${P}1`, `-${Q}2`, `-${R}3`, `-${end}4`];
  assert.equal(near(...four, "+new", ...moved, `+${R}4`), 4);
  // Two records swap, and two others that read like them have an edit of their own.
  const record = (id, value) => id.padEnd(4200) + value;
  const { drawn, nearChange } = shorten(
    ...["A1", "B2", "C0", "D0"].map(([id, value]) => `-${record(id, value)}`),
    ...["B1", "A2", "C5", "D6"].map(([id, value]) => `+${record(id, value)}`),
  );
  assert.equal(nearChange, 6);
  const shown = drawn.map((line) => line.slice(1).trim());
  assert.deepEqual(shown, ["A", "2", "0", "0", "1", "A", "5", "6"]);
  // A hundred records with the same edit, in order and with two of them swapped.
  const ids = Array.from({ length: 100 }, (_, i) => `R${i}`);
  const records = (sign, names, value) =>
    names.map((id) => sign + record(id, value));
  const old = records("-", ids, "0");
  assert.equal(near(...old, ...records("+", ids, "1")), 200);
  const swapped = [...ids.slice(0, 40), ids[41], ids[40], ...ids.slice(42)];
  assert.equal(near(...old, ...records("+", swapped, "1")), 198);
});

test("one limit on comparing rows holds for a whole text", () => {
  const end = "x".repeat(200);
  /** A pair, an added line that reads like its old one, and `count` rows a side
   *  that are the same. */
  const block = (name, count) => {
    const row = name.repeat(4000) + end;
    const rows = (sign) => new Array(count).fill(sign);
    return [
      `-${row}1`,
      ...rows("-"),
      `+${row}2`,
      `+${end}1`,
      ...rows("+"),
      " z",
    ];
  };
  const placed = (...blocks) => shorten(...blocks.flat()).nearChange;
  // 900 rows a side leave room for two such blocks, and then for small ones.
  const [p, q, r] = ["p", "q", "r"].map((name) => block(name, 900));
  assert.equal(placed(p, q), 4);
  assert.equal(placed(p, q, r), 4);
  assert.equal(placed(p, q, r, block("s", 9)), 6);
  // What is too long to compare keeps no place.
  assert.equal(placed(block("p", 1500)), 0);
  // Rows that no row of the other side reads like cost nothing.
  const others = (sign) =>
    Array.from({ length: 2500 }, (_, i) => `${sign}${sign}${i}`);
  const pair = (sign, value) =>
    ["a", "b"].map((id) => `${sign}${id.padEnd(4200)}${value}`);
  assert.equal(
    placed([...pair("-", 1), ...others("-"), ...pair("+", 2), ...others("+")]),
    4,
  );
  // Fifty pairs, each old line of which ends in the beginning of the pair before it.
  // Comparing them takes the whole limit, once 38 of them have their places.
  const start = (i) => end + String(i).padStart(4, "0") + "a".repeat(3795);
  const pairs = Array.from({ length: 50 }, (_, i) => i);
  const chain = [
    ...pairs.map((i) => `-${start(i + 1)}${start(i)}`),
    ...new Array(1900).fill(`-${end}Z`),
    `+${start(0)}`,
    ...pairs.map((i) => `+${start(i + 1)}${end}Z`),
  ];
  assert.equal(placed(chain), 76);
});

/** What shows of a drawn line: no carriage return, and no blanks at its end. */
const visible = (line) => line.replaceAll("\r", "").trimEnd();

/** The most rows that two sides have in common, in one order, where `isSame` says
 *  whether row `i` of the one and row `j` of the other are the same. */
const inOrder = (before, after, isSame) => {
  let counts = new Array(after.length + 1).fill(0);
  before.forEach((_, i) => {
    const next = [0];
    after.forEach((_, j) => {
      const most = Math.max(counts[j + 1], next[j]);
      next.push(isSame(i, j) ? counts[j] + 1 : most);
    });
    counts = next;
  });
  return counts[after.length];
};

// A reader follows a diff by the rows that are the same on both sides, in order. Cut
// at their ends, lines show which ones those are. Drawn from near a change, two
// different lines can read alike, and a row that moved seems to have stayed. So rows
// that read alike that way may never add to what both sides share.
/** Whether that fails for a block, at a cut of 12. Null where no line has a place. */
const hidesMove = (before, after) => {
  const { text, nearChange } = shortenLongLines(
    [...before.map((row) => `-${row}`), ...after.map((row) => `+${row}`)].join(
      "\n",
    ),
    12,
  );
  if (nearChange === 0) return null;
  const drawn = text.split("\n").map((line) => visible(line.slice(1)));
  const [old, now] = [before, after].map((side) =>
    side.map((row) => visible(row.slice(0, 11))),
  );
  const isSame = (i, j) => old[i] === now[j];
  const readsSame = (i, j) =>
    isSame(i, j) || drawn[i] === drawn[before.length + j];
  return inOrder(old, now, readsSame) > inOrder(old, now, isSame);
};

test("drawn near their changes, two sides never share more rows than cut at their ends", () => {
  const [P, Q, end] = ["abcdefghijklmn", "qrstuvwxyzqrst", "xyxyxy"];
  const blank = "      ";
  const counts = { true: 0, false: 0, null: 0 };
  for (const rows of [
    [P, Q, ""].flatMap((s) => [`${s}${end}1`, `${s}${end}2`]),
    [P, ""].flatMap((s) => [`${s}${blank}`, `${s}${blank}X`]),
  ]) {
    const sides = rows.flatMap((a) => [
      [a],
      ...rows.flatMap((b) => [[a, b], ...rows.map((c) => [a, b, c])]),
    ]);
    // Without a long row there is no pair, and the two are interchangeable.
    const olds = sides.filter((side) =>
      side.find((row) => row.length > 12)?.startsWith(P),
    );
    for (const before of olds)
      for (const after of sides) counts[hidesMove(before, after)]++;
  }
  assert.equal(counts.true, 0);
  assert.ok(counts.false > 5000);
});

test("nor do they in blocks of four to six rows a side", () => {
  let seed = 7;
  const random = (count) => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let n = Math.imul(seed ^ (seed >>> 15), seed | 1);
    n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
    return ((n ^ (n >>> 14)) >>> 0) % count;
  };
  const starts = ["abcdefghijklmn", "opqrstuvwxyzab", "cdefghijklmnop", ""];
  const marks = ["1", "2", "3", "1 ", "\r2"];
  const row = (start) => `${start}xyxyxy${marks[random(5)]}`;
  const counts = { true: 0, false: 0, null: 0 };
  for (let i = 0; i < 6000; i++) {
    // The same rows on both sides, each moved on by some places, and up to two more.
    const [by, more] = [random(4), [random(3), random(3)]];
    const sides = [0, by].map((shift, side) => [
      ...starts.map((_, k) => row(starts[(k + shift) % 4])),
      ...Array.from({ length: more[side] }, () => row(starts[random(4)])),
    ]);
    counts[hidesMove(...sides)]++;
  }
  assert.equal(counts.true, 0);
  assert.ok(counts.false > 500);
});

test("hasLineLongerThan leaves the CR of a CRLF out, and only that one", () => {
  const at = "a".repeat(4000);
  const rows = [
    ["", false],
    ["\n", false],
    ["\r\n", false],
    [at, false],
    [`${at}a`, true],
    [`${at}\n`, false],
    [`${at}a\n`, true],
    [`${at}\r\n`, false],
    [`${at}a\r\n`, true],
    [`b\r\n${at}\r\nb`, false],
    [`b\r\n${at}a\r\nb`, true],
    // No final newline.
    [`b\r\n${at}`, false],
    [`b\r\n${at}a`, true],
    // A lone CR counts: at the end, in the middle, and one more before a CRLF.
    [`${at}\r`, true],
    [`${at.slice(1)}\rb\n`, true],
    [`${at}\r\r\n`, true],
  ];
  for (const [text, longer] of rows)
    assert.equal(
      hasLineLongerThan(text, 4000),
      longer,
      JSON.stringify(text).replace(at, "<4000>"),
    );
  assert.equal(hasLineLongerThan("\r\n", 0), false);
});
