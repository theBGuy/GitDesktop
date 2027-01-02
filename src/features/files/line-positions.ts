// Places in a file's text, and where they go when the text changes. Import-free, so
// scripts/file-view-text.test.mjs loads it under Node's type stripping.

/** A place in the file: a line's index, and UTF-16 units into the whole line. */
export interface LinePosition {
  line: number;
  column: number;
}

/** Below 0 when `a` comes first, 0 when they are the same place. */
export function comparePositions(a: LinePosition, b: LinePosition): number {
  return a.line - b.line || a.column - b.column;
}

/** The end of the last line. Null for a text without lines. */
export function endOfText(lines: readonly string[]): LinePosition | null {
  const line = lines.length - 1;
  return line < 0 ? null : { line, column: lines[line].length };
}

/** Where line `line` starts in `text`, walking its line feeds on from `from`, the start of line
 *  `fromLine`. */
function lineStart(
  text: string,
  line: number,
  from: number,
  fromLine: number,
): number {
  let at = from;
  for (let i = fromLine; i < line; i++) {
    const feed = text.indexOf("\n", at);
    if (feed === -1) return text.length;
    at = feed + 1;
  }
  return at;
}

/** The file's own characters between two places, given in either order, line endings as stored.
 *  From the first character to the last it is the whole text, its final newline included. */
export function textBetween(
  text: string,
  lines: readonly string[],
  a: LinePosition,
  b: LinePosition,
): string {
  const order = comparePositions(a, b);
  if (order === 0) return "";
  const [start, end] = order < 0 ? [a, b] : [b, a];
  const last = endOfText(lines);
  if (
    last !== null &&
    comparePositions(start, { line: 0, column: 0 }) === 0 &&
    comparePositions(end, last) === 0
  )
    return text;
  const startLine = lineStart(text, start.line, 0, 0);
  const endLine = lineStart(text, end.line, startLine, start.line);
  return text.slice(startLine + start.column, endLine + end.column);
}

/** Once a search for a line has compared this many, it takes no line above in its place, and one
 *  for a whole block gives up. */
const MOST_COMPARED = 1_000_000;

/** How far around a line its surroundings count. */
const AROUND = 8;

/** From this length on a line is trimmed once in a lookup, since it can come up in a million pairs.
 *  A shorter one costs more to remember than to trim. */
const LONG_LINE = 500;

/** Line `index`, given as `line`, without the spaces around it; `known` keeps it for the next time. */
function trimOnce(
  line: string,
  index: number,
  known: Map<number, string>,
): string {
  let text = known.get(index);
  if (text === undefined) {
    text = line.trim();
    known.set(index, text);
  }
  return text;
}

/** The line of `next` that stands for line `index` of `old`: the same line where the texts agree
 *  from either end, else its twin in the part that changed or its place under the twin of a line
 *  above, whichever has the surest twin, else the line with its number, held to that part. It
 *  always names a line, so a caller that needs the same text compares it. */
export function keptLine(
  old: readonly string[],
  next: readonly string[],
  index: number,
): number {
  const shorter = Math.min(old.length, next.length);
  let head = 0;
  while (head < shorter && old[head] === next[head]) head++;
  if (index < head) return index;
  let tail = 0;
  while (
    tail < shorter - head &&
    old[old.length - 1 - tail] === next[next.length - 1 - tail]
  )
    tail++;
  if (index >= old.length - tail) return index + next.length - old.length;
  const changedEnd = next.length - tail;
  // The old side's lines are few, so each is remembered; the new side's can be the whole file.
  const oldTrimmed = new Map<number, string>();
  const nextTrimmed = new Map<number, string>();
  /** Whether a line of `old`, given with its trimmed text, and line `at` of `next` read the same but
   *  for the spaces around them, so that a stretch that was only indented is still itself. */
  const alike = (line: string, bare: string, at: number): boolean => {
    const other = next[at];
    if (line === other) return true;
    if (other === undefined) return false;
    // A line without spaces around it is its own text, so one as long that reads the same is the
    // same line.
    if (line.length === other.length && bare.length === line.length)
      return false;
    return (
      bare ===
      (other.length < LONG_LINE
        ? other.trim()
        : trimOnce(other, at, nextTrimmed))
    );
  };
  let compared = 0;
  /** How many lines in a row agree on either side. */
  const agreeing = (from: number, at: number): number => {
    let count = 0;
    for (const step of [-1, 1])
      for (let away = 1; away <= AROUND; away++) {
        const near = from + step * away;
        const line = old[near];
        if (line === undefined) break;
        const bare = trimOnce(line, near, oldTrimmed);
        if (!alike(line, bare, at + step * away)) break;
        count++;
      }
    return count;
  };
  /** Of the lines alike, the one whose surroundings agree most, the nearest on a tie. One without
   *  an agreeing neighbour is none: a blank line or a bracket is alike everywhere. */
  const twinOf = (from: number): { at: number; agree: number } => {
    const line = old[from];
    const bare = trimOnce(line, from, oldTrimmed);
    let twin = 0;
    let most = 0;
    const reach = Math.max(from - head, changedEnd - 1 - from);
    for (let away = 0; away <= reach && most < 2 * AROUND; away++)
      for (const at of [from - away, from + away]) {
        if (at < head || at >= changedEnd) continue;
        compared++;
        if (!alike(line, bare, at)) continue;
        const count = agreeing(from, at);
        if (count > most) {
          twin = at;
          most = count;
        }
      }
    return { at: twin, agree: most };
  };
  // A blank line or a bracket that was edited still has twins, among other lines, so any but the
  // surest waits for the lines above.
  let best = { at: 0, agree: 0 };
  for (let up = 0; up <= 50 && index - up >= head; up++) {
    const { at, agree } = twinOf(index - up);
    if (agree > best.agree) best = { at: at + up, agree };
    if (best.agree >= 2 * AROUND || compared >= MOST_COMPARED) break;
  }
  if (best.agree > 0) return Math.min(next.length - 1, best.at);
  return Math.max(0, Math.min(index, changedEnd, next.length - 1));
}

/** Where line `line` of `old` is in `next`; null when it can't be told: its text is gone, or several
 *  lines have it, no neighbor says which is this one, and the line with its number reads
 *  otherwise. `kept` is `keptLine`'s answer for it, for a caller that has it. */
export function movedLine(
  old: readonly string[],
  next: readonly string[],
  line: number,
  kept?: number,
): number | null {
  if (old === next) return line;
  const text = old[line];
  if (text === undefined) return null;
  const at = kept ?? keptLine(old, next, line);
  if (next[at] === text) return at;
  // Its neighbors all changed, and a text that is there only once needs none.
  const only = next.indexOf(text);
  return only !== -1 &&
    next.indexOf(text, only + 1) === -1 &&
    old.indexOf(text) === old.lastIndexOf(text)
    ? only
    : null;
}

/** How many lines down the text between two places of `old`, given in either order, stands in
 *  `next`: where its first line went, or its last, or, for several lines, the one place where they
 *  all stand. Null when none of these finds it, or no line is left for its end. */
export function movedBlock(
  old: readonly string[],
  next: readonly string[],
  a: LinePosition,
  b: LinePosition,
): number | null {
  if (old === next) return 0;
  const [start, end] = comparePositions(a, b) <= 0 ? [a, b] : [b, a];
  const first = start.line;
  // A triple click ends at the start of the next line, of which it takes nothing.
  const last = end.column === 0 && end.line > first ? end.line - 1 : end.line;
  let compared = 0;
  const isThere = (by: number) => {
    if (next[end.line + by] === undefined) return false;
    for (let line = first; line <= last; line++) {
      // A long line takes longer to compare.
      compared += 1 + (old[line].length >> 6);
      if (old[line] !== next[line + by]) return false;
    }
    return true;
  };
  for (const line of first === last ? [first] : [first, last]) {
    const at = movedLine(old, next, line);
    if (at !== null && isThere(at - line)) return at - line;
  }
  if (first === last) return null;
  compared = 0;
  let only: number | null = null;
  let at = next.indexOf(old[first]);
  while (at !== -1) {
    if (compared >= MOST_COMPARED) return null;
    if (isThere(at - first)) {
      if (only !== null) return null;
      only = at - first;
    }
    at = next.indexOf(old[first], at + 1);
  }
  return only;
}

/** How far from a line that is gone the one that stands for it is looked for. */
const MOST_AWAY = 1_000;

/** Where line `line` of `old` is in `next`, and which way from it the line there was before: 0 is
 *  that line itself, perhaps edited; 1 a later one and -1 an earlier one, so that its own is gone.
 *  Lines are compared without the spaces around them, as in `keptLine`. */
export function carriedLine(
  old: readonly string[],
  next: readonly string[],
  line: number,
): { at: number; was: -1 | 0 | 1 } {
  const at = keptLine(old, next, line);
  const text = next[at]?.trim();
  if (text === old[line]?.trim()) return { at, was: 0 };
  const moved = movedLine(old, next, line, at);
  if (moved !== null) return { at: moved, was: 0 };
  for (let away = 1; away <= MOST_AWAY; away++) {
    if (old[line + away]?.trim() === text) return { at, was: 1 };
    if (old[line - away]?.trim() === text) return { at, was: -1 };
  }
  return { at, was: 0 };
}

/** A line and a column, as compilers and editors write a place. */
const LINE_AND_COLUMN = /^([\s,0-9]*[0-9]\s*):.*$/s;

/** What a line number field keeps of what was typed or pasted into it. */
export const digitsOf = (typed: string): string =>
  typed.replace(LINE_AND_COLUMN, "$1").replace(/[^0-9]/g, "");

/** The line a typed number goes to, held to the file's lines; null when there is no number to go
 *  by, or no line. */
export function typedLine(typed: string, lineCount: number): number | null {
  const digits = digitsOf(typed);
  if (digits === "" || lineCount < 1) return null;
  return Math.min(lineCount, Math.max(1, Number(digits)));
}
