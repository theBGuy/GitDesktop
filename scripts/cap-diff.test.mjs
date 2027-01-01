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
    cutLines: [
      // Not cut, but it reads like the line the emoji was cut off.
      { marker: "+", kept: "ab", rest: "" },
      { marker: "+", kept: "abc", rest: "d" },
      { marker: "+", kept: "ab", rest: emoji },
    ],
  });
  assert.deepEqual(shortenLongLines("+ab\n", 4), {
    text: "+ab\n",
    shortened: 0,
    cutLines: [],
  });
});

test("a cut line keeps its marker, its drawn text and its rest", () => {
  const cap = DIFF_MAX_LINE_CHARS;
  const long = "ab, ".repeat(1500);
  const { text, cutLines } = shortenLongLines(
    ["@@ -1,2 +1,2 @@", `-${long}`, `+${long}x`, ` ${long}y`, " z"].join("\n"),
    cap,
  );
  assert.deepEqual(
    cutLines.map(({ marker }) => marker),
    ["-", "+", " "],
  );
  cutLines.forEach(({ marker, kept, rest }, i) => {
    assert.ok(text.split("\n")[i + 1] === marker + kept);
    assert.ok(kept + rest === long + ["", "x", "y"][i]);
  });
  const rest = long.slice(cap - 1);
  assert.ok(restsText(cutLines) === `${rest}\n${rest}x\n${rest}y`);
  assert.equal(restsLength(cutLines), 3 * rest.length + 2);
  assert.equal(restsLength([]), 0);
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
