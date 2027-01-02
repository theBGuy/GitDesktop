/**
 * Find-in-page matching over the text of a rendered prose pane, plus the small
 * index and scroll helpers the bar uses. Import-free so
 * `scripts/find-in-page.test.mjs` loads it straight from `src/` under Node's
 * type stripping: keep it free of runtime imports.
 */

/** One text node's text, in document order. `breakBefore` starts a block (a
 *  match never crosses it); `pre` marks text under a `<pre>`, which is always a
 *  block of its own, so one block is all `pre` or all not. */
export interface TextPiece {
  text: string;
  pre: boolean;
  breakBefore: boolean;
}

/** A position in a piece's own text, in UTF-16 code units. */
export interface PiecePoint {
  piece: number;
  offset: number;
}

/** A match, `end` exclusive, mapped back onto the original pieces. */
export interface MatchSpan {
  start: PiecePoint;
  end: PiecePoint;
}

export interface FindOptions {
  matchCase: boolean;
  wholeWord: boolean;
}

const WHITESPACE = /\s/;
const WHITESPACE_RUNS = /\s+/g;
const NON_WHITESPACE = /\S/;
const WORD_CHAR = /^[\p{L}\p{M}\p{N}_]$/u;
const NO_WORD_CHAR = /[^\p{L}\p{M}\p{N}_]/gu;

/** A letter, combining mark or number of any script, or `_`. */
export function isWordChar(codePoint: string): boolean {
  return WORD_CHAR.test(codePoint);
}

const FINAL_SIGMA = String.fromCodePoint(0x3c2);
const SIGMA = String.fromCodePoint(0x3c3);

/** Unicode simple case folds (CaseFolding.txt C + S) that `toLowerCase` misses,
 *  each one UTF-16 unit to one: the micro sign folds to mu, long s to s. */
export const SIMPLE_FOLDS: ReadonlyMap<string, string> = new Map(
  [
    [0xb5, 0x3bc],
    [0x17f, 0x73],
    [0x345, 0x3b9],
    [0x3d0, 0x3b2],
    [0x3d1, 0x3b8],
    [0x3d5, 0x3c6],
    [0x3d6, 0x3c0],
    [0x3f0, 0x3ba],
    [0x3f1, 0x3c1],
    [0x3f5, 0x3b5],
    [0x1c80, 0x432],
    [0x1c81, 0x434],
    [0x1c82, 0x43e],
    [0x1c83, 0x441],
    [0x1c84, 0x442],
    [0x1c85, 0x442],
    [0x1c86, 0x44a],
    [0x1c87, 0x463],
    [0x1c88, 0xa64b],
    [0x1e9b, 0x1e61],
    [0x1fbe, 0x3b9],
    [0x1fd3, 0x390],
    [0x1fe3, 0x3b0],
    [0xfb05, 0xfb06],
  ].map(([from, to]): [string, string] => [
    String.fromCodePoint(from),
    String.fromCodePoint(to),
  ]),
);

/** Lower-cases code point by code point, keeping each one's length: a code
 *  point whose lower case has another length (U+0130) stays as it is, so every
 *  folded index still maps onto the same index of the text. Final sigma folds
 *  to sigma, the lower case a capital sigma takes out of context. */
function fold(s: string): string {
  let out = "";
  for (const cp of s) {
    const lower = SIMPLE_FOLDS.get(cp) ?? cp.toLowerCase();
    if (lower === FINAL_SIGMA) out += SIGMA;
    else out += lower.length === cp.length ? lower : cp;
  }
  return out;
}

/** One block's searchable text with, per code unit, the piece range it stands
 *  for. Outside `<pre>` a whitespace run is one U+0020 that covers the whole
 *  run, across pieces included. */
interface Block {
  pre: boolean;
  text: string;
  startPiece: number[];
  startOffset: number[];
  endPiece: number[];
  endOffset: number[];
}

function buildBlocks(pieces: readonly TextPiece[]): Block[] {
  const blocks: Block[] = [];
  let block: Block | null = null;
  let chars: string[] = [];
  let inRun = false;
  const finish = () => {
    if (block) block.text = chars.join("");
  };
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (block === null || piece.breakBefore) {
      finish();
      block = {
        pre: piece.pre,
        text: "",
        startPiece: [],
        startOffset: [],
        endPiece: [],
        endOffset: [],
      };
      blocks.push(block);
      chars = [];
      inRun = false;
    }
    const { text } = piece;
    for (let o = 0; o < text.length; o++) {
      const ch = text[o];
      if (!block.pre && WHITESPACE.test(ch)) {
        if (inRun) {
          const last = chars.length - 1;
          block.endPiece[last] = i;
          block.endOffset[last] = o + 1;
          continue;
        }
        inRun = true;
        chars.push(" ");
      } else {
        inRun = false;
        chars.push(ch);
      }
      block.startPiece.push(i);
      block.startOffset.push(o);
      block.endPiece.push(i);
      block.endOffset.push(o + 1);
    }
  }
  finish();
  return blocks;
}

function firstCodePoint(s: string): string {
  return String.fromCodePoint(s.codePointAt(0) ?? 0);
}

function lastCodePoint(s: string): string {
  return codePointBefore(s, s.length);
}

/** The code point ending just before `at`, a surrogate pair read whole. */
function codePointBefore(s: string, at: number): string {
  const low = s.charCodeAt(at - 1);
  if (low >= 0xdc00 && low <= 0xdfff && at >= 2) {
    const high = s.charCodeAt(at - 2);
    if (high >= 0xd800 && high <= 0xdbff) return s.slice(at - 2, at);
  }
  return s.slice(at - 1, at);
}

/** A query ready to scan for: folded unless Match case, with whether each end
 *  must be a word boundary. */
interface Needle {
  text: string;
  testStart: boolean;
  testEnd: boolean;
}

function toNeedle(q: string, options: FindOptions): Needle {
  const text = options.matchCase ? q : fold(q);
  return {
    text,
    testStart: options.wholeWord && isWordChar(firstCodePoint(text)),
    testEnd: options.wholeWord && isWordChar(lastCodePoint(text)),
  };
}

/** Where the word that goes on at `from` ends. */
function wordEnd(hay: string, from: number): number {
  NO_WORD_CHAR.lastIndex = from;
  return NO_WORD_CHAR.exec(hay)?.index ?? hay.length;
}

/** Hands `hit` each match in one block's prepared text, in order and
 *  non-overlapping. Every search runs this one scan, so panes can't differ. */
function scan(
  hay: string,
  { text: needle, testStart, testEnd }: Needle,
  hit: (at: number, end: number) => void,
) {
  let from = 0;
  while (from + needle.length <= hay.length) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    const end = at + needle.length;
    const startOk =
      !testStart || at === 0 || !isWordChar(codePointBefore(hay, at));
    const endOk =
      !testEnd ||
      end === hay.length ||
      !isWordChar(String.fromCodePoint(hay.codePointAt(end) ?? 0));
    // From letter to letter instead, a long query in one long word is compared anew at each. No
    // match starts inside a word. Where one runs on into a word, none ends before that word does,
    // but the next can still start ahead of it.
    if (!startOk) from = wordEnd(hay, at);
    else if (!endOk) from = wordEnd(hay, end) - needle.length;
    else {
      hit(at, end);
      from = end;
    }
  }
}

/** Every match of `query` over `pieces`, in document order, non-overlapping
 *  and never across a block. The query is taken as typed: outside `<pre>` its
 *  whitespace runs fold to one space like the text's, inside `<pre>` neither
 *  side folds. Whole word tests an end only where the query's own character
 *  there is a word character, so `#123` matches in `see #123.`. */
export function findMatches(
  pieces: readonly TextPiece[],
  query: string,
  options: FindOptions,
): MatchSpan[] {
  if (!NON_WHITESPACE.test(query)) return [];
  const flatQuery = query.replace(WHITESPACE_RUNS, " ");
  const needles = {
    flat: toNeedle(flatQuery, options),
    pre: toNeedle(query, options),
  };
  const spans: MatchSpan[] = [];
  for (const block of buildBlocks(pieces)) {
    const hay = options.matchCase ? block.text : fold(block.text);
    scan(hay, block.pre ? needles.pre : needles.flat, (at, end) => {
      spans.push({
        start: { piece: block.startPiece[at], offset: block.startOffset[at] },
        end: {
          piece: block.endPiece[end - 1],
          offset: block.endOffset[end - 1],
        },
      });
    });
  }
  return spans;
}

/** Every match in `lines`, in order. Each is `length` UTF-16 units long:
 *  whitespace is exact and folding keeps length. */
export interface LineMatches {
  readonly count: number;
  /** The query's length. */
  readonly length: number;
  /** Per match, ascending: its line's index. `lines.length === count`. */
  readonly lines: Int32Array;
  /** Per match: where it starts in its whole line, in UTF-16 units. */
  readonly starts: Int32Array;
}

/** Each searched array's folded lines, filled as they are first scanned. */
const foldedLines = new WeakMap<readonly string[], string[]>();

const NON_ASCII = /\P{ASCII}/u;
/** Bounded outside ASCII: Chromium runs out of stack in one match of 8.4 million there. */
const ASCII_RUNS = /\p{ASCII}+|\P{ASCII}{1,100}/gu;

/** `fold`, by the native lower-casing wherever the characters are ASCII: no
 *  SIMPLE_FOLDS row is ASCII and no length changes there. `fold` looks at no
 *  context, and no run splits a surrogate pair. */
function foldLine(line: string): string {
  if (!NON_ASCII.test(line)) return line.toLowerCase();
  return line.replace(ASCII_RUNS, (run) =>
    NON_ASCII.test(run) ? fold(run) : run.toLowerCase(),
  );
}

const FIRST_CAPACITY = 1024;

function doubled(from: Int32Array) {
  const to = new Int32Array(from.length * 2);
  to.set(from);
  return to;
}

/**
 * `findMatches` over one `<pre>` block per line, without building pieces. Hand
 * it one array per text and never change that array: its folded lines are
 * cached on it.
 *
 * Measured over 20 MB in 506,804 lines (Node 24, Windows): `findMatches` took
 * 2.1 to 5.5 s a search and 1.2 to 2.3 GB of heap. Folding every line on every
 * search took 148 to 392 ms; with the cache and typed arrays it is 24 to 68 ms
 * (102 to 334 ms at 1.5 million matches) in 119 MB. Filling the cache takes 0.1
 * to 0.3 s where nearly every character is ASCII, 1.1 to 1.3 s where none is or
 * the two kinds alternate, and up to 3.1 s for one line without any.
 */
export function findInLines(
  lines: readonly string[],
  query: string,
  options: FindOptions,
): LineMatches {
  let count = 0;
  let lineOf = new Int32Array(FIRST_CAPACITY);
  let starts = new Int32Array(FIRST_CAPACITY);
  if (NON_WHITESPACE.test(query)) {
    const needle = toNeedle(query, options);
    let folded: string[] | null = null;
    if (!options.matchCase) {
      folded = foldedLines.get(lines) ?? [];
      foldedLines.set(lines, folded);
    }
    let line = 0;
    const hit = (start: number) => {
      if (count === lineOf.length) {
        lineOf = doubled(lineOf);
        starts = doubled(starts);
      }
      lineOf[count] = line;
      starts[count] = start;
      count++;
    };
    for (; line < lines.length; line++) {
      let hay = lines[line];
      if (folded) {
        folded[line] ??= foldLine(hay);
        hay = folded[line];
      }
      scan(hay, needle, hit);
    }
  }
  return {
    count,
    length: query.length,
    lines: lineOf.subarray(0, count),
    starts: starts.subarray(0, count),
  };
}

/** The first index in `sorted` holding `value` or more; its length when none. */
function lowerBound(sorted: Int32Array, value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid] < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** The matches on one line as indexes `[first, end)` into `matches`;
 *  `first === end` when it has none. */
export function lineMatchRange(
  matches: LineMatches,
  line: number,
): { first: number; end: number } {
  return {
    first: lowerBound(matches.lines, line),
    end: lowerBound(matches.lines, line + 1),
  };
}

/** The next or previous index, wrapping at both ends; from no current match
 *  (-1) it lands on the first (dir 1) or the last (dir -1). -1 when empty. */
export function stepIndex(current: number, count: number, dir: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return dir === 1 ? 0 : count - 1;
  return (current + dir + count) % count;
}

/** The current index carried across a re-count: clamped into the new range,
 *  -1 when nothing matches. */
export function carryIndex(previous: number, count: number): number {
  if (count <= 0) return -1;
  return Math.min(Math.max(previous, 0), count - 1);
}

/** "2 of 13" for the 0-based index 1 of 13 matches. */
export function countLabel(current: number, count: number): string {
  return `${current + 1} of ${count}`;
}

/** How far a scroller moves on one axis to show `[start, end]` inside
 *  `[viewStart, viewEnd]`: 0 when it is already inside. A match that fits is
 *  shown whole, with `margin` of room or as much of it as the view leaves; one
 *  taller than the view lines up its start `margin` below the view's start,
 *  or half the view below it when the view is shorter than two margins. */
export function revealDelta(
  start: number,
  end: number,
  viewStart: number,
  viewEnd: number,
  margin: number,
): number {
  if (start >= viewStart && end <= viewEnd) return 0;
  const room = viewEnd - viewStart - (end - start);
  if (room < 0)
    return start - Math.min(margin, (viewEnd - viewStart) / 2) - viewStart;
  const pad = Math.min(margin, room / 2);
  if (start < viewStart) return start - pad - viewStart;
  return end + pad - viewEnd;
}
