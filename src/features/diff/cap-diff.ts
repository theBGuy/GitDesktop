// The diff renderer (@git-diff-view/react) has no virtualization: it commits a
// DOM row for every line in one synchronous render, so a large file blocks the
// main thread on each file switch. Until/unless we virtualize, we cap how much
// of a big diff we hand it at once and offer a one-click "show full diff".

/** Past this many lines, a diff is capped to keep the render under ~1 frame. */
export const DIFF_LINE_CAP = 200;
/** The staging (Changes) view's cap: it carries per-hunk actions, so it keeps
 *  more on screen than the read-only surfaces before cutting. */
export const STAGING_DIFF_LINE_CAP = 1_000;
/** Content-mode line gate: past this a file isn't read in full (hunk-only
 *  path). Tighter than the renderer's syntax cap (SYNTAX_LINE_CAP, 15,000, in
 *  shiki-highlighter.ts) because content mode reads and highlights both whole
 *  files. */
export const HIGHLIGHT_MAX_LINES = 2000;

/** The staging view's content-mode eligibility: within its cap while capped,
 *  so a render showing capped rows is never content mode, and the full
 *  highlight gate once the user asked for the full diff. */
export function stagingContentMaxLines(showFull: boolean): number {
  return showFull ? HIGHLIGHT_MAX_LINES : STAGING_DIFF_LINE_CAP;
}

/**
 * The text length a highlight budget is judged on: content mode tokenizes both
 * whole files, so their combined length counts when it exceeds the diff's.
 */
export function highlightCostLength(
  textLength: number,
  content?: { old: string | null; new: string | null } | null,
): number {
  if (!content) return textLength;
  return Math.max(
    textLength,
    (content.old?.length ?? 0) + (content.new?.length ?? 0),
  );
}

/**
 * Lines in `text` as a reader counts them: the empty segment after a final
 * newline is not a line. Allocation-free. Shared by the cap and content-mode
 * eligibility so the two agree at the boundary.
 */
export function realLineCount(text: string): number {
  let n = 0;
  for (let k = 0; k < text.length; k++) {
    if (text.charCodeAt(k) === 10 /* \n */) n++;
  }
  return text.length > 0 && text.charCodeAt(text.length - 1) !== 10 ? n + 1 : n;
}

/** Per-line display cap: a longer line is cut in a diff, in Blame, in the code
 *  TODO excerpt and in the file viewer. Markdown code blocks and
 *  `HighlightedCode` keep it whole, without colors, and a diff never lays a file
 *  holding one around its hunks. */
export const DIFF_MAX_LINE_CHARS = 4_000;
/** Longest-line threshold past which a diff is treated as generated/minified. */
export const DIFF_MEGA_LINE_CHARS = 20_000;

/**
 * Length (in chars) of the longest line in `text`. Allocation-free scan (no
 * `split` — a single-line minified blob would otherwise build a whole-string
 * array), like {@link realLineCount}.
 */
export function longestLineLength(text: string): number {
  let longest = 0;
  let start = 0;
  for (let k = 0; k < text.length; k++) {
    if (text.charCodeAt(k) === 10 /* \n */) {
      if (k - start > longest) longest = k - start;
      start = k + 1;
    }
  }
  // The final line has no trailing \n.
  if (text.length - start > longest) longest = text.length - start;
  return longest;
}

/**
 * Whether a file's `text` has a line longer than `maxChars`. A CR right before
 * an LF is part of the line break, not of the line; any other CR counts.
 */
export function hasLineLongerThan(text: string, maxChars: number): boolean {
  let start = 0;
  for (;;) {
    const lf = text.indexOf("\n", start);
    if (lf === -1) return text.length - start > maxChars;
    const end = text.charCodeAt(lf - 1) === 13 /* \r */ ? lf - 1 : lf;
    if (end - start > maxChars) return true;
    start = lf + 1;
  }
}

/**
 * Cut one line to at most `maxChars`. `hidden` counts the UTF-16 units left
 * out, 0 when nothing was cut. A cut that would split a surrogate pair moves
 * one unit earlier, so no lone half of an emoji is ever shown.
 */
export function shortenLine(
  line: string,
  maxChars: number,
): { text: string; hidden: number } {
  if (line.length <= maxChars) return { text: line, hidden: 0 };
  const code = line.charCodeAt(maxChars - 1);
  const cut = code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars;
  return { text: line.slice(0, cut), hidden: line.length - cut };
}

/** What the end of a line cut by {@link shortenLine} says. */
export function hiddenNote(hidden: number): string {
  return `… ${hidden.toLocaleString()} more ${hidden === 1 ? "character" : "characters"} not shown`;
}

/** A line of a diff at the cap, and what {@link shortenLongLines} cut off it. */
export interface CutLine {
  /** The line's first character: which side of the diff it is on. */
  marker: string;
  /** What was cut in front of {@link CutLine.kept}, treated as the rest is.
   *  Empty unless the line is drawn from near its change. */
  head: string;
  /** The drawn line, without its marker. */
  kept: string;
  /** What was cut behind it, its long runs shortened (see `shortenRuns`), for the
   *  highlighter alone: around {@link CutLine.kept}, head and rest color the lines
   *  that follow as the whole line would, but for what a shortened run loses. Empty
   *  for a line drawn to its end. */
  rest: string;
}

/** Whether the highlighter needs more of `line` than is drawn. */
export const isCutShort = ({ head, rest }: CutLine): boolean =>
  head !== "" || rest !== "";

export const NO_CUT_LINES: readonly CutLine[] = [];

/** Longest rest that is colored: with the kept text, a line that the app draws
 *  without asking first. */
const REST_MAX_CHARS = DIFF_MEGA_LINE_CHARS - DIFF_MAX_LINE_CHARS;
/** All the rests of one text, whose costs add up in one synchronous pass. A line
 *  with a head counts as if it were cut at its end, so that drawing it from near its
 *  change never puts a diff over this limit. The color budget counts what is really
 *  read, heads included, and can still leave them out. */
const RESTS_MAX_CHARS = 64_000;
/** Embedded data and long names: letters and digits joined by one mark, or by
 *  any number of underscores. */
const JOINED_RUN = /[A-Za-z0-9]+(?:(?:[+/$-]|_+)[A-Za-z0-9]+)*/g;
const JOINED_RUN_MAX_CHARS = 256;
/** The marks of a joined run that come in pairs in some language: a regular
 *  expression's, Markdown's emphasis, a dollar-quoted string's. */
const PAIRED_MARKS = ["/", "_", "$"];
/** Bare words between blanks. */
const WORD_RUN = /[A-Za-z0-9]+(?:\s+[A-Za-z0-9]+)*/g;
const WORD_RUN_MAX_CHARS = 1_000;
/** A doubled `+` or `/` breaks image data into many joined runs, which together
 *  can pass the limit of a rest. Only a stretch over that limit is taken whole: a
 *  shorter one fits without it, and may be code, where a `//` opens a comment or
 *  ends an expression. */
const DATA_RUN = /[A-Za-z0-9+/]+/g;
const DOUBLED_MARK = /[+/]{2}/;
/** One character again and again, by its first 32, since a length limit in the
 *  expression would count every shorter run over and over. Brackets stay: their
 *  number has to match the ones already drawn. */
const SAME_RUN = /([^\p{L}\p{N}()[\]{}<>])\1{31,}/gu;
const SAME_RUN_MAX_CHARS = 256;
/** What is left of one: a count that divides by two, three and four as before,
 *  for the marks that come in pairs, in threes or in fours. */
const SAME_RUN_KEPT = 60;
const SAME_RUN_CYCLE = 12;

/** The two ends of `run` around `middle`, which keeps them from joining. */
const endsOf = (run: string, middle: string) =>
  `${run.slice(0, 32)}${middle}${run.slice(-32)}`;

/** The marks that `run` loses an odd number of, each followed by a `0`. */
function oddMarks(run: string): string {
  const dropped = run.slice(32, -32);
  const odd = PAIRED_MARKS.filter(
    (mark) => dropped.split(mark).length % 2 === 0,
  );
  return odd.map((mark) => `${mark}0`).join("");
}

/**
 * `cut` with its long runs shortened to their ends: highlight.js can take time
 * that grows with the square of one. Of the marks that open and close something,
 * an odd number stays odd. What a run over its limit holds in its middle is lost
 * to the highlighter: a keyword, or part of a delimiter longer than that.
 *
 * Image data keeps a `//`, which may open a comment. Rows of one character come
 * last, so that only those no name and no words hold are left.
 */
function shortenRuns(cut: string): string {
  return cut
    .replace(DATA_RUN, (run) => {
      if (run.length <= REST_MAX_CHARS || !DOUBLED_MARK.test(run)) return run;
      const comment = run.includes("//") ? "//0" : "";
      return endsOf(run, `0${oddMarks(run)}${comment}`);
    })
    .replace(JOINED_RUN, (run) =>
      run.length > JOINED_RUN_MAX_CHARS
        ? endsOf(run, `0${oddMarks(run)}`)
        : run,
    )
    .replace(WORD_RUN, (run) =>
      run.length > WORD_RUN_MAX_CHARS ? endsOf(run, "0") : run,
    )
    .replace(SAME_RUN, (run, char: string) => {
      const count = run.length / char.length;
      return count > SAME_RUN_MAX_CHARS
        ? char.repeat(SAME_RUN_KEPT + (count % SAME_RUN_CYCLE))
        : run;
    });
}

/** The heads and rests of `cutLines` as one text: with the drawn text, it tells
 *  whether two diffs are colored alike. A line with a head adds its drawn text,
 *  since a line drawn from near its change doesn't show by its length. */
export function restsText(cutLines: readonly CutLine[]): string {
  const withHeads = cutLines.some(({ head }) => head !== "");
  return cutLines
    .map(({ head, kept, rest }) =>
      withHeads ? [head, head === "" ? "" : kept, rest].join("\n") : rest,
    )
    .join("\n");
}

/** How many characters the heads and rests of `cutLines` add to what an engine
 *  reads. */
export function restsLength(cutLines: readonly CutLine[]): number {
  return cutLines.reduce(
    (sum, { head, rest }) => sum + head.length + rest.length,
    0,
  );
}

/** How much of a line is drawn in front of its change, when that lies past the
 *  cut. */
const CHANGE_LEAD_CHARS = 200;

/** What is drawn of `line` from character `start` on, behind its marker. */
const drawnFrom = (line: string, start: number, maxChars: number): string =>
  shortenLine(line[0] + line.slice(start), maxChars).text;

/** What shows of a drawn line: a diff draws no carriage return, and blanks at the
 *  end look like none. */
const visible = (text: string) => text.replaceAll("\r", "").trimEnd();

/** The most rows that are compared for one text. The time grows with the product of
 *  a block's two sides, and a hunk can be made to have long ones. */
const MAX_ROW_COMPARISONS = 4_000_000;

/** A line of a change block by numbers for what shows of it, the same for the same
 *  text: cut at its end, near its change if it has a place, and as it is drawn. */
interface BlockRow {
  line: number;
  isAdded: boolean;
  atEnd: number;
  near: number;
  drawn: number;
}

/** A removed and an added row that have a place. */
type PlacedPair = readonly [BlockRow, BlockRow];

/** The most rows that two sides have in common, in one order: those that are the same
 *  when cut at their ends and, with `asDrawn`, those that read alike as drawn. */
function sharedRows(
  before: readonly BlockRow[],
  after: readonly BlockRow[],
  asDrawn: boolean,
): number {
  // One row of the usual table, written over the one above it.
  const counts = new Uint32Array(after.length + 1);
  for (const row of before) {
    let diagonal = 0;
    for (let k = 1; k <= after.length; k++) {
      const above = counts[k];
      const other = after[k - 1];
      if (row.atEnd === other.atEnd || (asDrawn && row.drawn === other.drawn))
        counts[k] = diagonal + 1;
      else if (counts[k - 1] > above) counts[k] = counts[k - 1];
      diagonal = above;
    }
  }
  return counts[after.length];
}

/** Whether two pairs changed places and have rows that read alike near their changes,
 *  so that they look like pairs that stay. */
function isHiddenSwap(a: PlacedPair, b: PlacedPair): boolean {
  return (
    a[0].line < b[0].line !== a[1].line < b[1].line &&
    a.some(({ near }) => b.some((row) => row.near === near))
  );
}

/** The pairs of a block that are cut at their ends after all, since their places would
 *  hide that rows moved. `limit` holds the comparisons left for the whole text. */
function pairsHidingMoves(
  rows: readonly BlockRow[],
  pairs: readonly PlacedPair[],
  limit: { left: number },
): readonly PlacedPair[] {
  // Near their changes, different rows can read alike: a cut at their ends shows
  // their beginnings, which tell them apart. Few diffs have such rows. A line can be
  // drawn either way in the end, so both of its texts count.
  const first = new Map<number, number>();
  const ambiguous = new Set<number>();
  for (const { atEnd, near } of rows)
    for (const text of [atEnd, near]) {
      if ((first.get(text) ?? atEnd) !== atEnd) ambiguous.add(text);
      first.set(text, atEnd);
    }
  const mistaken = pairs.filter((pair) =>
    pair.some(({ near }) => ambiguous.has(near)),
  );
  if (mistaken.length === 0) return [];

  // A row that reads like none of the other side is never shared.
  const matching = (isAdded: boolean) => {
    const others = rows.filter((row) => row.isAdded !== isAdded);
    const texts = new Set(others.flatMap(({ atEnd, near }) => [atEnd, near]));
    return rows.filter(
      (row) =>
        row.isAdded === isAdded &&
        (texts.has(row.atEnd) || texts.has(row.near)),
    );
  };
  const [before, after] = [matching(false), matching(true)];
  const comparisons = before.length * after.length;
  const shared = (asDrawn: boolean) => {
    if (comparisons > limit.left) return null;
    limit.left -= comparisons;
    return sharedRows(before, after, asDrawn);
  };
  const atEnds = shared(false);
  // A reader follows a diff by the rows that both sides have, in order: with more of
  // them than a cut at the ends shows, a row that moved seems to have stayed. What
  // is too long to compare counts as hiding that.
  const hidesMove = () => {
    const asDrawn = shared(true);
    return atEnds === null || asDrawn === null || asDrawn > atEnds;
  };

  // Mostly nothing moved, and all of them stay.
  const isSwapped = mistaken.some((pair, k) =>
    mistaken.slice(0, k).some((other) => isHiddenSwap(pair, other)),
  );
  if (!isSwapped && !hidesMove()) return [];
  const draw = (pair: PlacedPair, isNear: boolean) => {
    for (const row of pair) row.drawn = isNear ? row.near : row.atEnd;
  };
  for (const pair of mistaken) draw(pair, false);
  // Otherwise one after the other gets its places back, unless that hides a move.
  const kept: PlacedPair[] = [];
  return mistaken.filter((pair) => {
    draw(pair, true);
    const hides =
      kept.some((other) => isHiddenSwap(pair, other)) || hidesMove();
    if (hides) draw(pair, false);
    else kept.push(pair);
    return hides;
  });
}

/** Where the drawn part of each line in a pair starts, by the line's index: a
 *  removed and an added line of one change block that differ only past the cut,
 *  and would be drawn the same. Equal lines pair off too, without a place here, as do
 *  pairs whose places would hide that rows moved. */
function startsNearChange(
  lines: readonly string[],
  maxChars: number,
): ReadonlyMap<number, number> {
  const starts = new Map<number, number>();
  const lead = Math.min(CHANGE_LEAD_CHARS, maxChars >> 1);
  /** The block's removed lines that have no partner yet, by what is drawn. */
  const removed = new Map<string, number[]>();
  let hasAdded = false;
  /** The block's removed and added lines, pairs or not. */
  let block: number[] = [];
  /** The block's pairs with a place, each the removed line and the added one. */
  let pairs: (readonly [number, number])[] = [];
  const limit = { left: MAX_ROW_COMPARISONS };
  const takeBackHidingPlaces = () => {
    const numbers = new Map<string, number>();
    const numberOf = (i: number, start: number) => {
      const text = visible(drawnFrom(lines[i], start, maxChars).slice(1));
      const number = numbers.get(text) ?? numbers.size;
      numbers.set(text, number);
      return number;
    };
    const rows = new Map<number, BlockRow>();
    for (const line of block) {
      const atEnd = numberOf(line, 1);
      const start = starts.get(line);
      const near = start === undefined ? atEnd : numberOf(line, start);
      const isAdded = lines[line][0] === "+";
      rows.set(line, { line, isAdded, atEnd, near, drawn: near });
    }
    const placed = pairs.map(
      (pair) => pair.map((line) => rows.get(line)) as [BlockRow, BlockRow],
    );
    for (const pair of pairsHidingMoves([...rows.values()], placed, limit))
      for (const { line } of pair) starts.delete(line);
  };
  const endBlock = () => {
    if (pairs.length > 0) takeBackHidingPlaces();
    pairs = [];
    block = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = line[0];
    // "\ No newline at end of file" belongs to the line above it.
    if (marker === "\\") continue;
    if (marker !== "+" && (marker !== "-" || hasAdded)) {
      endBlock();
      removed.clear();
      hasAdded = false;
    }
    if (marker === "+") hasAdded = true;
    else if (marker !== "-") continue;
    block.push(i);
    if (line.length < maxChars - 1 || (hasAdded && removed.size === 0))
      continue;
    const kept = shortenLine(line, maxChars).text.slice(1);
    const same = removed.get(kept);
    if (marker === "-") {
      if (same) same.push(i);
      else removed.set(kept, [i]);
      continue;
    }
    const partner = same?.shift();
    if (partner === undefined) continue;
    const other = lines[partner];
    const end = Math.min(line.length, other.length);
    let at = kept.length + 1;
    while (at < end && line.charCodeAt(at) === other.charCodeAt(at)) at++;
    if (at === line.length && at === other.length) continue;
    const code = line.charCodeAt(at - lead);
    const start = code >= 0xdc00 && code <= 0xdfff ? at - lead - 1 : at - lead;
    starts.set(partner, start).set(i, start);
    pairs.push([partner, i]);
  }
  endBlock();
  return starts;
}

/**
 * Hard-shorten every line longer than `maxChars` so the un-virtualized renderer
 * never mounts a mega-line that freezes the main thread. Shortening a line is
 * {@link shortenLine}'s cut at its end, but where a removed and an added line differ
 * only past that cut, both are drawn from a little before their change, unless that
 * would hide that rows moved. The marker (`+`/`-`/space/`\`/`@`) stays, and
 * NO marker/ellipsis text is appended — a diff viewer must not display characters
 * that aren't in the file (the footer strip signals the shortening instead). Line
 * COUNT is unchanged, so `@@` hunk headers stay valid and line numbers stay true.
 * Fast-path: when no line exceeds the cap, return the ORIGINAL string with
 * `shortened: 0` (no split, no allocation) — the common case.
 *
 * `cutLines` lists the cut lines in order, and among them each uncut line that
 * can read like one, so that equal lines are told apart by their order. The lines
 * in front of the first `@@` are no code, so they are never listed. It is
 * empty when one line, or all together, would take too long to color: a rest that
 * opens something, beside a missing one that closes it, is worse than none.
 * `nearChange` counts the lines drawn from near their change.
 */
export function shortenLongLines(
  text: string,
  maxChars: number,
): {
  text: string;
  shortened: number;
  nearChange: number;
  cutLines: readonly CutLine[];
} {
  if (longestLineLength(text) <= maxChars)
    return { text, shortened: 0, nearChange: 0, cutLines: NO_CUT_LINES };
  // Past the fast-path we know at least one line overflows. Split once and
  // shorten in place — mutate only the lines that are cut — rather than
  // building a second array with `.map`.
  const lines = text.split("\n");
  const starts = startsNearChange(lines, maxChars);
  // A line drawn from near its change can be short, and another can read like it.
  const nearTexts = new Set<string>();
  for (const [i, start] of starts)
    nearTexts.add(drawnFrom(lines[i], start, maxChars).slice(1));
  const firstHunk = lines.findIndex((line) => line.startsWith("@@"));
  let shortened = 0;
  let cutLines: CutLine[] | null = [];
  let hiddenChars = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const start = starts.get(i) ?? 1;
    const isHeader = i < firstHunk;
    // A cut beside an emoji keeps one unit less than the cap.
    if (
      line.length < maxChars - 1 &&
      (isHeader || nearTexts.size === 0 || !nearTexts.has(line.slice(1)))
    )
      continue;
    const kept = drawnFrom(line, start, maxChars);
    let head = "";
    let rest = "";
    if (kept.length < line.length) {
      shortened++;
      lines[i] = kept;
      if (cutLines !== null && !isHeader) {
        head = shortenRuns(line.slice(1, start));
        rest = shortenRuns(line.slice(start + kept.length - 1));
        const atEnd = shortenLine(line, maxChars).text.length;
        hiddenChars +=
          head === "" ? rest.length : shortenRuns(line.slice(atEnd)).length;
        const room = DIFF_MEGA_LINE_CHARS - kept.length;
        if (head.length + rest.length > room || hiddenChars > RESTS_MAX_CHARS)
          cutLines = null;
      }
    }
    if (!isHeader)
      cutLines?.push({ marker: line[0], head, kept: kept.slice(1), rest });
  }
  return {
    text: lines.join("\n"),
    shortened,
    nearChange: starts.size,
    cutLines: cutLines ?? NO_CUT_LINES,
  };
}

interface CappedDiff {
  /** The (possibly shortened) unified-diff text to render. */
  text: string;
  /** Real diff lines hidden by the cap; 0 when nothing was cut. */
  hidden: number;
  /** Hunks kept intact, in order from the first; every hunk when hidden is 0. */
  wholeHunks: number;
  /** The first hunk alone overflowed and was cut mid-body. */
  cutHunk: boolean;
}

/** `@@` hunk starts in `text`, allocation-free. */
function countHunkStarts(text: string): number {
  let n = 0;
  for (let k = 0; k < text.length; k++) {
    if (
      (k === 0 || text.charCodeAt(k - 1) === 10) /* line start */ &&
      text.charCodeAt(k) === 64 /* @ */ &&
      text.charCodeAt(k + 1) === 64
    )
      n++;
  }
  return n;
}

/**
 * Cap a unified diff to at most `maxLines` real lines (see
 * {@link realLineCount}) so the un-virtualized renderer doesn't mount
 * thousands of rows at once. Cuts on hunk boundaries where it can; a single
 * oversized first hunk is cut mid-body with its `@@` header counts rewritten so
 * the result stays a valid hunk the renderer can parse.
 */
export function capDiffText(text: string, maxLines: number): CappedDiff {
  // Count without allocating — most diffs fit under the cap and never need the
  // full split (which builds an array as large as the whole diff).
  if (realLineCount(text) <= maxLines) {
    return {
      text,
      hidden: 0,
      wholeHunks: countHunkStarts(text),
      cutHunk: false,
    };
  }
  const lines = text.split("\n");
  // A final newline's empty segment is not a line: it never counts or renders.
  const end = text.endsWith("\n") ? lines.length - 1 : lines.length;

  // Header = everything before the first hunk (diff --git, index, ---, +++).
  const firstHunk = lines.findIndex((l) => l.startsWith("@@"));
  if (firstHunk === -1) {
    // No recognizable hunks — slice raw rather than guess.
    return {
      text: lines.slice(0, maxLines).join("\n"),
      hidden: end - maxLines,
      wholeHunks: 0,
      cutHunk: false,
    };
  }

  let i = firstHunk;
  let kept = firstHunk; // header lines are always kept
  let wholeHunks = 0;

  while (i < end) {
    // This hunk runs from i (an `@@` line) to the next `@@` or EOF.
    let j = i + 1;
    while (j < end && !lines[j].startsWith("@@")) j++;
    const hunkLen = j - i;

    if (kept + hunkLen <= maxLines) {
      kept += hunkLen;
      wholeHunks++;
      i = j;
      continue;
    }

    if (wholeHunks > 0) {
      // Already kept at least one whole hunk — stop on this clean boundary.
      return {
        text: lines.slice(0, i).join("\n"),
        hidden: end - i,
        wholeHunks,
        cutHunk: false,
      };
    }

    // The very first hunk overflows on its own — keep its header plus as much
    // body as fits, with the `@@` counts rewritten to match what we kept.
    const budget = Math.max(1, maxLines - kept - 1);
    const body = lines.slice(i + 1, Math.min(i + 1 + budget, end));
    const cut = i + 1 + body.length;
    return {
      text: [
        ...lines.slice(0, i),
        rewriteHunkHeader(lines[i], body),
        ...body,
      ].join("\n"),
      hidden: end - cut,
      wholeHunks: 0,
      cutHunk: true,
    };
  }

  return { text, hidden: 0, wholeHunks, cutHunk: false };
}

/** Rewrite a hunk header's line counts to match a truncated body. */
function rewriteHunkHeader(header: string, body: string[]): string {
  const m = header.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
  if (!m) return header;
  let oldCount = 0;
  let newCount = 0;
  for (const l of body) {
    const c = l[0];
    if (c === "+") newCount++;
    else if (c === "-") oldCount++;
    else if (c === "\\")
      continue; // "\ No newline at end of file" counts for neither
    else {
      oldCount++; // context line (leading space) belongs to both sides
      newCount++;
    }
  }
  return `@@ -${m[1]},${oldCount} +${m[2]},${newCount} @@${m[3]}`;
}
