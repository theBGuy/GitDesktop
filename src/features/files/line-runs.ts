import type { DiffAST } from "@git-diff-view/core";
import { DIFF_MAX_LINE_CHARS } from "@/features/diff/cap-diff";
import type {
  FileTokens,
  TokenStyle,
} from "@/features/diff/highlight-worker-shared";

export interface LineRun {
  text: string;
  /** highlight.js classes, colored by `.gd-code`. */
  className?: string;
  /** A Shiki token's `var(--gd-syn-*)` color. */
  color?: string;
  italic?: boolean;
  bold?: boolean;
}

/** `line` cut to `maxChars`, one earlier when that would split a surrogate
 *  pair; the same cut as `shortenLongLines`, without its scan of the whole line. */
export function cutLine(
  line: string,
  maxChars: number,
): { text: string; hidden: number } {
  if (line.length <= maxChars) return { text: line, hidden: 0 };
  const code = line.charCodeAt(maxChars - 1);
  const cut = code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars;
  return { text: line.slice(0, cut), hidden: line.length - cut };
}

/** A line as drawn: cut at the display cap. `text` is always a prefix of
 *  `line`; `hidden` counts the characters left out. */
export function displayLine(line: string): { text: string; hidden: number } {
  return cutLine(line, DIFF_MAX_LINE_CHARS);
}

function grown<T extends Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>>(
  from: T,
  into: T,
): T {
  into.set(from);
  return into;
}

/** Collects a file's tokens line by line. Every line, the last one too, is
 *  closed with `endLine`. */
export function createTokenWriter(): {
  /** Joins an equal neighbour in the same line; ignores length 0. */
  token(length: number, style: TokenStyle): void;
  endLine(): void;
  finish(): FileTokens;
} {
  let lineStarts = new Uint32Array(1024);
  let lines = 0;
  let ends = new Uint16Array(4096);
  let styles = new Uint16Array(4096);
  let count = 0;
  let column = 0;
  const palette: TokenStyle[] = [];
  const indexes = new Map<string, number>();

  const indexOf = ({ className, color, italic, bold }: TokenStyle): number => {
    const key = `${className ?? ""}|${color ?? ""}|${italic ? 1 : 0}${bold ? 1 : 0}`;
    const known = indexes.get(key);
    if (known !== undefined) return known;
    const style: TokenStyle = {};
    if (className) style.className = className;
    if (color) style.color = color;
    if (italic) style.italic = true;
    if (bold) style.bold = true;
    indexes.set(key, palette.length);
    return palette.push(style) - 1;
  };

  return {
    token(length, style) {
      if (length === 0) return;
      column += length;
      const index = indexOf(style);
      if (count > lineStarts[lines] && styles[count - 1] === index) {
        ends[count - 1] = column;
        return;
      }
      if (count === ends.length) {
        ends = grown(ends, new Uint16Array(count * 2));
        styles = grown(styles, new Uint16Array(count * 2));
      }
      ends[count] = column;
      styles[count] = index;
      count++;
    },
    endLine() {
      lines++;
      if (lines === lineStarts.length)
        lineStarts = grown(lineStarts, new Uint32Array(lines * 2));
      lineStarts[lines] = count;
      column = 0;
    },
    finish: () => ({
      lineStarts: lineStarts.slice(0, lines + 1),
      ends: ends.slice(0, count),
      styles: styles.slice(0, count),
      palette,
    }),
  };
}

type AstNode = DiffAST["children"][number];

/** The class a text directly inside `node` is drawn with, as a diff draws it.
 *  `.gd-code` has no flat rule for a title inside an `hljs-class`, so that one
 *  gets the class which carries the same color. */
function classOf(node: AstNode, parentClass: string): string {
  const own =
    "properties" in node ? (node.properties?.className as unknown) : undefined;
  const names = Array.isArray(own) ? own.map(String) : [];
  if (
    names.includes("hljs-title") &&
    !names.includes("class_") &&
    parentClass.split(" ").includes("hljs-class")
  )
    names.push("class_");
  return names.join(" ");
}

/** The tokens of a highlight.js tree: each text takes the class of its
 *  innermost element only, and splits at "\n". */
export function hljsTokens(ast: DiffAST): FileTokens {
  const writer = createTokenWriter();
  const walk = (nodes: readonly AstNode[], className: string) => {
    for (const node of nodes) {
      if (node.type === "text") {
        const { value } = node;
        let start = 0;
        for (;;) {
          const end = value.indexOf("\n", start);
          writer.token((end === -1 ? value.length : end) - start, {
            className,
          });
          if (end === -1) break;
          writer.endLine();
          start = end + 1;
        }
      } else if ("children" in node) {
        walk(node.children as AstNode[], classOf(node, className));
      }
    }
  };
  walk(ast.children, "");
  writer.endLine();
  return writer.finish();
}

/** The runs of drawn text `text`, which is line `line` of `tokens`. Joined they
 *  equal `text` whatever the tokens say: a gap or a misfit shows plain. */
export function runsOf(
  text: string,
  tokens: FileTokens,
  line: number,
): readonly LineRun[] {
  if (text === "") return [];
  const { lineStarts, ends, styles, palette } = tokens;
  const first = lineStarts[line] ?? 0;
  const last = lineStarts[line + 1] ?? first;
  if (last === first || ends[last - 1] > text.length) return [{ text }];
  const runs: LineRun[] = [];
  let start = 0;
  for (let i = first; i < last; i++) {
    runs.push({ text: text.slice(start, ends[i]), ...palette[styles[i]] });
    start = ends[i];
  }
  if (start < text.length) runs.push({ text: text.slice(start) });
  return runs;
}
