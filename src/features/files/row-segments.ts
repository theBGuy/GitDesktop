// A drawn line's colored runs, split where a match of the find bar starts or ends. Its one
// runtime import is a relative .ts file, so scripts/file-view-text.test.mjs loads it under Node.
import { type LineMatches, lineMatchRange } from "../find/find-text.ts";
import type { LineRun } from "./line-runs.ts";

/** Whether a piece of a row belongs to a match, the current one or another. */
export type SegmentMark = "match" | "current";

export interface RowSegment extends LineRun {
  mark?: SegmentMark;
}

/** The segments of one drawn line; their texts joined equal the runs' joined. A marked one keeps
 *  its run's weight and slant alone, since a mark brings its own colors. One line can hold
 *  millions of matches, so the walk ends at the first one that isn't drawn. */
export function rowSegments(
  runs: readonly LineRun[],
  drawnLength: number,
  matches: LineMatches | null,
  index: number,
  current: number,
): readonly RowSegment[] {
  if (matches === null || matches.count === 0) return runs;
  const { first, end } = lineMatchRange(matches, index);
  if (first === end) return runs;
  const segments: RowSegment[] = [];
  let match = first;
  let matchStart = matches.starts[match];
  let runStart = 0;
  for (const run of runs) {
    const runEnd = runStart + run.text.length;
    let at = runStart;
    while (at < runEnd) {
      while (match < end && matchStart + matches.length <= at) {
        match++;
        matchStart = match < end ? matches.starts[match] : drawnLength;
      }
      const drawn = match < end && matchStart < drawnLength;
      const inside = drawn && matchStart <= at;
      const edge = !drawn
        ? runEnd
        : inside
          ? matchStart + matches.length
          : matchStart;
      const to = Math.min(runEnd, edge);
      const text = run.text.slice(at - runStart, to - runStart);
      if (inside) {
        const { italic, bold } = run;
        const mark = match === current ? "current" : "match";
        segments.push({ text, italic, bold, mark });
      } else segments.push({ ...run, text });
      at = to;
    }
    runStart = runEnd;
  }
  return segments;
}

/** Whether a match starts in or reaches into the part of a line that isn't drawn, and whether it
 *  is the current one. Matches ascend, so the line's last one answers for all of them. */
export function hiddenMark(
  matches: LineMatches | null,
  index: number,
  drawnLength: number,
  current: number,
): SegmentMark | null {
  if (matches === null || matches.count === 0) return null;
  const { first, end } = lineMatchRange(matches, index);
  const reaches = (k: number) =>
    matches.starts[k] + matches.length > drawnLength;
  if (first === end || !reaches(end - 1)) return null;
  return current >= first && current < end && reaches(current)
    ? "current"
    : "match";
}
