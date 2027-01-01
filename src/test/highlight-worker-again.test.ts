import { expect, it } from "vitest";
import {
  DIFF_MAX_LINE_CHARS,
  shortenLongLines,
} from "@/features/diff/cap-diff";
import { handle } from "@/features/diff/highlight-worker";
import {
  djb2,
  type HighlightWorkRequest,
} from "@/features/diff/highlight-worker-shared";

const textOf = (node: object): string => {
  if ("value" in node) return String(node.value);
  return "children" in node && Array.isArray(node.children)
    ? node.children.map(textOf).join("")
    : "";
};

// The main thread finds a side's tree by its text, so a side left out of an
// answer is drawn without colors.
const texts = async (req: HighlightWorkRequest) => {
  const sides = (await handle(req))?.sides ?? [];
  for (const { raw, ast } of sides) {
    expect(textOf(ast)).toBe(raw);
    expect(JSON.stringify(ast)).toContain("--gd-syn-keyword");
  }
  return sides.map((s) => s.raw);
};

it.each([
  ["tsx", "export const Row = () => <p>one</p>;"],
  ["rust", "pub fn row() -> u32 { 1 }"],
])(
  "answers with both sides each time a %s diff is asked for",
  async (lang, line) => {
    const old = `${line}\n`;
    const now = `${line} // now\n`;
    const req: HighlightWorkRequest = {
      id: 1,
      filePath: `row.${lang}`,
      lang,
      hunkText: `--- a/row\n+++ b/row\n@@ -1,1 +1,1 @@\n-${line}\n+${line} // now\n`,
      cutLines: [],
      content: { old, new: now },
      tmGrammar: null,
    };
    for (let time = 0; time < 3; time++) {
      expect(await texts(req), `request ${time + 1}`).toEqual([old, now]);
    }
    // Only the new side is a text the worker hasn't seen.
    const edited = `${now}// more\n`;
    expect(await texts({ ...req, content: { old, new: edited } })).toEqual([
      old,
      edited,
    ]);
  },
);

const change = (old: string, now: string): HighlightWorkRequest => ({
  id: 1,
  filePath: "row.tsx",
  lang: "tsx",
  hunkText: `--- a/row\n+++ b/row\n@@ -1,1 +1,1 @@\n-${old}+${now}`,
  cutLines: [],
  content: { old, new: now },
  tmGrammar: null,
});

it("gives each side its own tree when their texts share a hash", async () => {
  const old = "export const aB = 1;\n";
  const now = "export const ba = 1;\n";
  expect(djb2(old)).toBe(djb2(now));
  expect(await texts(change(old, now))).toEqual([old, now]);
});

it("sends one tree for two identical sides", async () => {
  const text = "export const same = 1;\n";
  expect(await texts(change(text, text))).toEqual([text]);
});

it("colors two sides drawn alike by rests that agree, else as drawn", async () => {
  const open = `/* ${"lorem, ".repeat(700)}`;
  const ask = async (oldEnd: string, newEnd: string, withRests = true) => {
    const text = [
      "--- a/x.rs",
      "+++ b/x.rs",
      "@@ -1,3 +1,3 @@",
      `-${open}${oldEnd}`,
      // Between the two, so that they are no pair: each side has two such lines.
      ` ${open}${oldEnd}`,
      `+${open}${newEnd}`,
      "-let after = 1;",
      "\\ No newline at end of file",
      "+let after = 1;",
      "",
    ].join("\n");
    const short = shortenLongLines(text, DIFF_MAX_LINE_CHARS);
    const answer = await handle({
      id: 1,
      filePath: "x.rs",
      lang: "rust",
      hunkText: short.text,
      cutLines: withRests ? short.cutLines : [],
      content: null,
      tmGrammar: null,
    });
    expect(answer?.sides).toHaveLength(1);
    return JSON.stringify(answer?.sides[0].ast);
  };
  const asDrawn = await ask("*/", "", false);
  expect(asDrawn).not.toContain("--gd-syn-keyword");
  expect(await ask("*/", "")).toBe(asDrawn);
  expect(await ask("", "*/")).toBe(asDrawn);
  expect(await ask("*/", "*/")).toContain("--gd-syn-keyword");
});
