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

/**
 * Hard-shorten every line longer than `maxChars` so the un-virtualized renderer
 * never mounts a mega-line that freezes the main thread. Shortening a line is
 * {@link shortenLine}'s cut at its end: the diff marker char (`+`/`-`/space/`\`/`@`)
 * is index 0, so it's preserved, and NO marker/ellipsis text is appended — a
 * diff viewer must not display characters that aren't in the file (the footer
 * strip signals the shortening instead). Line COUNT is unchanged, so `@@` hunk
 * headers stay valid and line numbers stay true. Fast-path: when no line
 * exceeds the cap, return the ORIGINAL string with `shortened: 0` (no split, no
 * allocation) — the common case.
 */
export function shortenLongLines(
  text: string,
  maxChars: number,
): { text: string; shortened: number } {
  if (longestLineLength(text) <= maxChars) return { text, shortened: 0 };
  // Past the fast-path we know at least one line overflows. Split once and
  // shorten in place — mutate only the overflowing entries — rather than
  // building a second array with `.map`.
  const lines = text.split("\n");
  let shortened = 0;
  for (let i = 0; i < lines.length; i++) {
    const { text: kept, hidden } = shortenLine(lines[i], maxChars);
    if (hidden === 0) continue;
    shortened++;
    lines[i] = kept;
  }
  return { text: lines.join("\n"), shortened };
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
