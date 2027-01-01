// What a diff pane says in place of rows. The Changes pane's no-selection message
// is shared by DiffViewer and the eager Suspense fallback that stands in for it,
// so the two can never disagree. Import-free so
// scripts/diff-resting-message.test.mjs loads it under Node's type stripping.

/** A diff that has changes but no rows: its build failed, or its view crashed. */
export const DIFF_FAILED_MESSAGE = "This file's diff couldn't be displayed.";

/** What a pane says when `createDiffFile` gave it no build of `text`. Only a
 *  blank text has no changes; any other null is a build that failed, and calling
 *  that unchanged would hide a change from a reviewer. */
export function noBuildMessage(text: string): string {
  return text.trim() === "" ? "No changes to show" : DIFF_FAILED_MESSAGE;
}

/** Mirrors `STATUS_READ_FAILED_REASON` (sync-controls-state.ts), which the
 *  Changes tab's error block shows; the test pins the two equal. */
const STATUS_READ_FAILED = "Couldn't read the repository status";

/** The failed-read reason while `statusReadFailed`, the Changes tab's sticky
 *  gate (`data === undefined && errorUpdateCount > 0`), which outranks
 *  `statusPending` because each poll of that read flips back to pending. Else
 *  "No changes to review" once the read has settled with no entries, and
 *  "Select a file to see its changes" otherwise. A failed refetch keeps its
 *  data, so its message is the healthy one. */
export function restingDiffMessage(
  statusPending: boolean,
  entryCount: number,
  statusReadFailed: boolean,
): string {
  if (statusReadFailed) return STATUS_READ_FAILED;
  return !statusPending && entryCount === 0
    ? "No changes to review"
    : "Select a file to see its changes";
}
