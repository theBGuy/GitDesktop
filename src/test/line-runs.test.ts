import { readFileSync } from "node:fs";
import { highlighter } from "@git-diff-view/core";
import { describe, expect, it } from "vitest";
import {
  DIFF_MAX_LINE_CHARS,
  shortenLongLines,
} from "@/features/diff/cap-diff";
import { installPatchedJsGrammars } from "@/features/diff/hljs-ts-no-jsx";
import {
  createTokenWriter,
  displayLine,
  hljsTokens,
  type LineRun,
  runsOf,
} from "@/features/files/line-runs";

const engine = highlighter.getHighlighterEngine();
installPatchedJsGrammars(engine);

const joined = (runs: readonly LineRun[]) => runs.map((r) => r.text).join("");

/** Each line's runs for a whole text colored in one pass. */
function colored(lang: string, lines: readonly string[]): LineRunsByLine {
  const drawn = lines.map((line) => displayLine(line).text);
  const tokens = hljsTokens(engine.highlight(lang, drawn.join("\n")));
  return drawn.map((text, i) => runsOf(text, tokens, i));
}
type LineRunsByLine = (readonly LineRun[])[];

const classesOf = (runs: readonly LineRun[], text: string) =>
  runs.filter((r) => r.text === text).map((r) => r.className);

describe("displayLine", () => {
  const pair = "\u{1f600}";
  const rows: [name: string, line: string, kept: number][] = [
    ["an empty line", "", 0],
    ["a line at the cap", "x".repeat(4_000), 4_000],
    ["a line one past the cap", "x".repeat(4_001), 4_000],
    [
      "a surrogate pair across the cap",
      `${"x".repeat(3_999)}${pair}tail`,
      3_999,
    ],
    [
      "a surrogate pair ending at the cap",
      `${"x".repeat(3_998)}${pair}y`,
      4_000,
    ],
  ];
  it.each(rows)("cuts %s", (_name, line, kept) => {
    const { text, hidden } = displayLine(line);
    expect(text.length).toBe(kept);
    expect(line.startsWith(text)).toBe(true);
    expect(hidden).toBe(line.length - kept);
    // A diff cuts its lines at the same place.
    expect(text).toBe(shortenLongLines(line, DIFF_MAX_LINE_CHARS).text);
  });
});

describe("the token writer", () => {
  it("joins equal neighbours in a line, never across lines", () => {
    const writer = createTokenWriter();
    writer.token(2, { color: "red" });
    writer.token(0, { color: "blue" });
    writer.token(1, { color: "red", italic: false, bold: false });
    writer.token(1, { color: "red", italic: true });
    writer.endLine();
    writer.token(3, { color: "red", italic: true });
    writer.endLine();
    const tokens = writer.finish();
    expect(runsOf("abcd", tokens, 0)).toEqual([
      { text: "abc", color: "red" },
      { text: "d", color: "red", italic: true },
    ]);
    expect(runsOf("efg", tokens, 1)).toEqual([
      { text: "efg", color: "red", italic: true },
    ]);
    // A style without a member leaves it out, rather than setting it false.
    expect(Object.keys(runsOf("abcd", tokens, 0)[0])).toEqual([
      "text",
      "color",
    ]);
  });

  it("holds more lines and tokens than it starts with room for", () => {
    const writer = createTokenWriter();
    for (let line = 0; line < 5_000; line++) {
      writer.token(1, { color: "red" });
      writer.token(1, { color: "blue" });
      writer.endLine();
    }
    const tokens = writer.finish();
    expect(tokens.lineStarts.length).toBe(5_001);
    expect(tokens.ends.length).toBe(10_000);
    expect(runsOf("ab", tokens, 4_999)).toEqual([
      { text: "a", color: "red" },
      { text: "b", color: "blue" },
    ]);
  });
});

describe("runsOf", () => {
  const writer = createTokenWriter();
  writer.token(3, { color: "red" });
  writer.endLine();
  const tokens = writer.finish();

  it("gives an empty line no runs", () => {
    expect(runsOf("", tokens, 0)).toEqual([]);
  });
  it("shows the rest plain when the tokens stop short", () => {
    expect(runsOf("abc\r", tokens, 0)).toEqual([
      { text: "abc", color: "red" },
      { text: "\r" },
    ]);
  });
  it("ends a token that reaches past the line with the line", () => {
    expect(runsOf("ab", tokens, 0)).toEqual([{ text: "ab", color: "red" }]);
  });
  it("shows a line without tokens plain", () => {
    expect(runsOf("abc", tokens, 1)).toEqual([{ text: "abc" }]);
    expect(runsOf("abc", tokens, 9)).toEqual([{ text: "abc" }]);
  });
});

describe("highlight.js runs", () => {
  it.each([
    ["markup and entities", ["a < b && c", "&amp; <tag> &lt;", 'x = "&quot;"']],
    ["an empty file", [""]],
    ["one line", ["const a = 1;"]],
    ["one line and an empty one", ["const a = 1;", ""]],
    ["a lone carriage return", ["const a = 1;\r", "const b = 2;"]],
    ["an astral character", ['const a = "\u{1f600}";', "b"]],
  ])("keep the text of %s", (_name, lines) => {
    const runs = colored("typescript", lines);
    expect(runs.map(joined)).toEqual(lines);
  });

  it("color a construct's middle lines", () => {
    const comment = colored("typescript", ["/* a", "middle", "z */ let b;"]);
    expect(comment[1]).toEqual([{ text: "middle", className: "hljs-comment" }]);
    const template = colored("typescript", ["let a = `x", "middle", "y`;"]);
    expect(template[1]).toEqual([{ text: "middle", className: "hljs-string" }]);
  });

  it("end where the line's drawn text does, before half an emoji too", () => {
    const string = (inner: string) => `"${inner}" + b`;
    const lines = [
      string("x".repeat(5_000)),
      string("x".repeat(3_998) + "\u{1f600}"),
    ];
    const tokens = hljsTokens(engine.highlight("typescript", lines.join("\n")));
    expect([...tokens.ends]).toEqual([4_000, 4_000]);
    for (const [i, line] of lines.entries()) {
      const { text } = displayLine(line);
      expect(text.length).toBe(4_000 - i);
      expect(runsOf(text, tokens, i)).toEqual([
        { text, className: "hljs-string" },
      ]);
    }
  });

  it("carry the innermost class only", () => {
    const [runs] = colored("typescript", ["let a = `x${b}y`;"]);
    expect(classesOf(runs, "`x")).toEqual(["hljs-string"]);
    // `hljs-subst`, never the string around it.
    expect(classesOf(runs, "${b}")).toEqual(["hljs-subst"]);
  });

  it("mark a class's title, which has no flat rule of its own", () => {
    const runs = colored("php", ["<?php", "class Foo { function bar() {} }"]);
    expect(classesOf(runs[1], "Foo")).toEqual(["hljs-title class_"]);
    expect(classesOf(runs[1], "bar")).toEqual(["hljs-title"]);
  });

  it.each([
    ["src/features/repository/BranchSwitcher.tsx", "tsx"],
    ["src-tauri/src/github/pr.rs", "rust"],
  ])(
    "join to every drawn line of %s",
    (file, lang) => {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      const runs = colored(lang, lines);
      const wrong = lines.filter(
        (line, i) => joined(runs[i]) !== displayLine(line).text,
      );
      expect(lines.length).toBeGreaterThan(1_000);
      expect(wrong).toEqual([]);
      expect(runs.flat().some((run) => run.className)).toBe(true);
    },
    60_000,
  );
});
