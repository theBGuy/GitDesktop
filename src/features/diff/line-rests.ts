import type {
  DiffAST,
  DiffFile,
  DiffFileHighlighter,
} from "@git-diff-view/core";
import { type CutLine, isCutShort } from "./cap-diff.ts";

// No engine is imported here, since the highlight worker loads this too.

/** A stretch of a text. */
interface Range {
  at: number;
  length: number;
}

/** `raw`, one side's text, with each cut line's head and rest around what was
 *  kept of it, and where those are; null when it has none or one can't be placed. */
function withRests(
  raw: string,
  cutLines: readonly CutLine[],
): { text: string; rests: Range[] } | null {
  const wanted = cutLines.filter(isCutShort).length;
  if (wanted === 0) return null;
  const shortest = Math.min(...cutLines.map(({ kept }) => kept.length));
  /** The cut lines by their drawn text, each text's first one last. */
  const places = new Map<string, number[]>();
  for (let i = cutLines.length - 1; i >= 0; i--) {
    const { kept } = cutLines[i];
    const same = places.get(kept);
    if (same) same.push(i);
    else places.set(kept, [i]);
  }
  const rests: Range[] = [];
  let text = "";
  let copied = 0;
  const putIn = (cut: string, at: number) => {
    if (cut === "") return;
    text += raw.slice(copied, at);
    copied = at;
    rests.push({ at: text.length, length: cut.length });
    text += cut;
  };
  let placed = 0;
  let next = 0;
  // By its line breaks, never split: a hunk deep in a file has a blank line here
  // for each line before it.
  for (let start = 0; start <= raw.length; ) {
    const lf = raw.indexOf("\n", start);
    const end = lf === -1 ? raw.length : lf;
    if (end - start >= shortest) {
      // In order, past any that the library doesn't draw as code.
      const same = places.get(raw.slice(start, end));
      let match = same?.pop();
      while (match !== undefined && match < next) match = same?.pop();
      if (match !== undefined) {
        next = match + 1;
        const { head, rest } = cutLines[match];
        putIn(head, start);
        putIn(rest, end);
        if (isCutShort(cutLines[match])) placed++;
      }
    }
    start = end + 1;
  }
  return placed === wanted ? { text: text + raw.slice(copied), rests } : null;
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
 * cut line is read with its head and rest, whose colors are then taken out again.
 * Without them, a string or a comment that lost its end would run on into the lines
 * after it. Call it after `initRaw`, which builds the two texts.
 *
 * An engine whose tree doesn't hold exactly the text it was given colors the drawn
 * text, as without this. All else is `inner`'s own, its name too, by which the
 * library tells whether a text it keeps is colored already: on a thread with the
 * library's cache, `file` needs a `uuid` that holds both.
 */
export function withLineRests(
  inner: DiffFileHighlighter,
  file: Pick<DiffFile, "_oldFileContent" | "_newFileContent">,
  cutLines: readonly CutLine[],
): DiffFileHighlighter {
  if (!cutLines.some(isCutShort)) return inner;
  // Old and new can draw the same text of two lines that differ. Where that leaves
  // two equal texts, nothing tells which side is asked for, so both are colored as
  // drawn unless their whole texts agree.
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
