import type { DiffFile } from "@git-diff-view/react";
import type { MouseEvent } from "react";
import { clipTitleFromText } from "@/lib/clip-title";

/** The rows-level container every library view renders inside: a literal, so
 *  Tailwind sees it. App.css's gutter rule queries it by name (`diff-rows`). */
export const DIFF_ROWS_ROOT_CLASS = "@container/diff-rows";
/** The file's line-number digit count, read by App.css's narrow gutter rule. */
export const GUTTER_DIGITS_VAR = "--gd-diff-digits";
/** The room the staging view's hunk overlay takes, measured; App.css reserves
 *  it on the `@@` row so the header text never runs under the buttons. */
export const HUNK_RESERVE_VAR = "--gd-hunk-reserve";

/** Digits of the largest line number, from the inputs the library measures
 *  its own gutter with; never below one. */
export function gutterDigits(
  file: Pick<DiffFile, "unifiedLineLength" | "fileLineLength">,
): number {
  const largest = Math.max(file.unifiedLineLength, file.fileLineLength);
  return Math.max(1, String(Math.max(0, largest)).length);
}

const HUNK_TEXT = "tr.diff-line-hunk td.diff-line-hunk-content > div";

/** Delegated `mouseover`: titles a one-line `@@` row only while it is clipped.
 *  `clipTitleFromText` reads `currentTarget`, which here is the wrapper, so it
 *  gets the row's text div through a one-property adapter. */
export function titleClippedHunkRow(e: MouseEvent<HTMLElement>): void {
  if (!(e.target instanceof Element)) return;
  const div = e.target.closest<HTMLElement>(HUNK_TEXT);
  if (div === null || !e.currentTarget.contains(div)) return;
  clipTitleFromText({ currentTarget: div } as MouseEvent<HTMLElement>);
}
