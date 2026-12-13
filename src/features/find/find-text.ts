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
  const prepare = (q: string) => (options.matchCase ? q : fold(q));
  const needles = { flat: prepare(flatQuery), pre: prepare(query) };
  const spans: MatchSpan[] = [];
  for (const block of buildBlocks(pieces)) {
    const needle = block.pre ? needles.pre : needles.flat;
    const hay = options.matchCase ? block.text : fold(block.text);
    const testStart = options.wholeWord && isWordChar(firstCodePoint(needle));
    const testEnd = options.wholeWord && isWordChar(lastCodePoint(needle));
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
      if (!startOk || !endOk) {
        from = at + firstCodePoint(hay.slice(at, at + 2)).length;
        continue;
      }
      spans.push({
        start: { piece: block.startPiece[at], offset: block.startOffset[at] },
        end: {
          piece: block.endPiece[end - 1],
          offset: block.endOffset[end - 1],
        },
      });
      from = end;
    }
  }
  return spans;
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
