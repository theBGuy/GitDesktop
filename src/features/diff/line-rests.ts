import type {
  DiffAST,
  DiffFile,
  DiffFileHighlighter,
} from "@git-diff-view/core";
import type { CutLine } from "./cap-diff.ts";

// No engine is imported here, since the highlight worker loads this too.

/** A stretch of a text. */
interface Range {
  at: number;
  length: number;
}

/** `raw`, one side's text, with each cut line's rest behind what was kept of it,
 *  and where those rests are; null when it has none or one can't be placed. */
function withRests(
  raw: string,
  cutLines: readonly CutLine[],
): { text: string; rests: Range[] } | null {
  const wanted = cutLines.filter(({ rest }) => rest !== "").length;
  if (wanted === 0) return null;
  const shortest = Math.min(...cutLines.map(({ kept }) => kept.length));
  const rests: Range[] = [];
  let text = "";
  let copied = 0;
  let next = 0;
  // By its line breaks, never split: a hunk deep in a file has a blank line here
  // for each line before it.
  for (let start = 0; start <= raw.length; ) {
    const lf = raw.indexOf("\n", start);
    const end = lf === -1 ? raw.length : lf;
    if (end - start >= shortest) {
      const line = raw.slice(start, end);
      // In order, past any that the library doesn't draw as code.
      const match = cutLines.findIndex(
        ({ kept }, i) => i >= next && kept === line,
      );
      if (match !== -1) {
        next = match + 1;
        const { rest } = cutLines[match];
        if (rest !== "") {
          text += raw.slice(copied, end);
          copied = end;
          rests.push({ at: text.length, length: rest.length });
          text += rest;
        }
      }
    }
    start = end + 1;
  }
  return rests.length === wanted
    ? { text: text + raw.slice(copied), rests }
    : null;
}

/** `ast` without the text in `ranges`, which are in ascending order, nor the
 *  nodes that leaves empty; and the text it then holds. */
function takeOut(
  ast: DiffAST,
  ranges: readonly Range[],
): { ast: DiffAST; text: string } {
  let next = 0;
  let pos = 0;
  let text = "";
  const keptOf = (value: string): string => {
    const start = pos;
    pos += value.length;
    let kept = "";
    let from = 0;
    while (next < ranges.length && ranges[next].at < pos) {
      const { at, length } = ranges[next];
      if (at - start > from) kept += value.slice(from, at - start);
      from = at + length - start;
      // It goes on in the next node.
      if (from > value.length) break;
      next++;
    }
    return kept + value.slice(from);
  };
  const walk = (nodes: DiffAST["children"]): DiffAST["children"] => {
    const out: DiffAST["children"] = [];
    for (const node of nodes) {
      if (node.type === "text") {
        const value = keptOf(node.value);
        text += value;
        if (value !== "") out.push({ type: "text", value });
      } else if ("children" in node) {
        const children = walk(node.children);
        if (children.length > 0) out.push({ ...node, children } as typeof node);
      }
    }
    return out;
  };
  const children = walk(ast.children);
  return { ast: { ...ast, children }, text };
}

/**
 * `inner`, coloring `file`'s two texts as if the diff had cut no line short: each
 * cut line is read with its rest, whose colors are then taken out again. Without
 * the rest, a string or a comment that lost its end would run on into the lines
 * after it. Call it after `initRaw`, which builds the two texts.
 *
 * An engine whose tree doesn't hold exactly the text it was given colors the drawn
 * text, as without this. All else is `inner`'s own, its name too, by which the
 * library tells whether a text it keeps is colored already: on a thread with the
 * library's cache, `file` needs a `uuid` that holds the rests.
 */
export function withLineRests(
  inner: DiffFileHighlighter,
  file: Pick<DiffFile, "_oldFileContent" | "_newFileContent">,
  cutLines: readonly CutLine[],
): DiffFileHighlighter {
  if (!cutLines.some(({ rest }) => rest !== "")) return inner;
  // Old and new can keep the same start of a line and differ in its rest. Where
  // that leaves two equal texts, nothing tells which side is asked for, so both
  // are colored as drawn unless their rests agree.
  const sideOf = (raw: string, marker: string) =>
    withRests(
      raw,
      cutLines.filter((line) => line.marker === marker || line.marker === " "),
    );
  const getAST: DiffFileHighlighter["getAST"] = (raw, ...args) => {
    const isOld = raw === file._oldFileContent;
    const isNew = raw === file._newFileContent;
    const whole = isOld ? sideOf(raw, "-") : isNew ? sideOf(raw, "+") : null;
    const isOneText =
      !isOld || !isNew || sideOf(raw, "+")?.text === whole?.text;
    if (whole !== null && isOneText) {
      const ast = inner.getAST(whole.text, ...args);
      const trimmed = ast && takeOut(ast, whole.rests);
      if (trimmed?.text === raw) return trimmed.ast;
    }
    return inner.getAST(raw, ...args);
  };
  // By prototype: the library's highlight.js instance holds its members in
  // properties that a spread would leave out.
  return Object.create(inner, { getAST: { value: getAST } });
}
