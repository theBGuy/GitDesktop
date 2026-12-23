// No runtime imports: scripts/hide-whitespace.test.mjs loads this under Node.
import type { StagingSide } from "./undecodable-note";

type WriteKind = "stage" | "unstage" | "discard";

/** A diff read with whitespace hidden: its hunks skip lines and carry new-side
 *  context, so no patch may be built from it. */
export function whitespaceWritesOff(
  d: { whitespaceHidden?: boolean } | undefined,
): boolean {
  return d?.whitespaceHidden === true;
}

/** The Changes diff's note while whitespace is hidden, per side: the staged
 *  side offers Unstage, the others Stage and Discard. */
export const WHITESPACE_STRIP_COPY: Record<StagingSide, string> = {
  unstaged:
    "Whitespace changes are hidden, so hunks and lines can't be staged or discarded from this view.",
  untracked:
    "Whitespace changes are hidden, so hunks and lines can't be staged or discarded from this view.",
  staged:
    "Whitespace changes are hidden, so hunks and lines can't be unstaged from this view.",
};

export const WHITESPACE_HUNK_REASON: Record<WriteKind, string> = {
  stage: "Show whitespace changes to stage this hunk",
  unstage: "Show whitespace changes to unstage this hunk",
  discard: "Show whitespace changes to discard this hunk",
};

export const WHITESPACE_REFUSAL: Record<WriteKind, string> = {
  stage: "Whitespace changes are hidden, so nothing was staged.",
  unstage: "Whitespace changes are hidden, so nothing was unstaged.",
  discard: "Whitespace changes are hidden, so nothing was discarded.",
};

export const WHITESPACE_ANNOUNCEMENT: { hidden: string; shown: string } = {
  hidden: "Whitespace changes are hidden. Hunk and line actions are off.",
  shown: "Whitespace changes are shown.",
};

/** An agent transcript's step diff read with whitespace hidden: it has no hunk
 *  or line actions to switch off, so it says only what the diff leaves out. */
export const WHITESPACE_HIDDEN_NOTE = "Whitespace changes are hidden.";

export const WHITESPACE_COMPOSER_HELD =
  "Finish or close the comment you're writing (here or in another tab), then change the whitespace view.";

/** The layout twin: switching Unified/Split rebuilds the view, and an editor
 *  open inside a diff (a line composer, or a comment edit, a thread reply or a
 *  pending draft's edit in an anchor row) would lose its text with it. */
export const LAYOUT_COMPOSER_HELD =
  "Finish or close the comment you're writing (here or in another tab), then change the diff display.";

/** Show full diff rebuilds only its own diff, so it holds only on an editor
 *  open inside that diff (`diffEditorOpen` over the diff's root). */
export const SHOW_FULL_COMPOSER_HELD =
  "Finish or close the comment you're writing, then show the full diff.";

/** The list's Refresh re-reads the open pull request, which can rebuild its
 *  diff: an editor open inside a diff holds that half of the press. */
export const OPEN_PR_REFRESH_HELD = (noun: string) =>
  `Finish or close the comment you're writing in a diff (here or in another tab), then refresh again to update the open ${noun}.`;

/** A line composer over rows kept for an open editor while the file's newer
 *  text waits behind them: its line is the earlier text's, so it can't post. */
export const DIFF_ROWS_HELD_REASON =
  "This file's diff was updated. Close what you're writing in it to see the new diff.";

// Both diff settings are app-wide and hidden tabs keep their DOM under
// `<Activity>`, so a flip from any pane rebuilds a hidden tab's composer too.
// Every writer of either setting checks its probe first
// (scripts/hide-whitespace.test.mjs pins the roster).

/** Every editor that can be open inside a rendered diff: the line composer, and inside an anchor row a
 *  comment edit, a thread Reply box or a pending draft's edit. A rebuild of the diff drops their text
 *  unless the editor keep (editor-keep.tsx) puts it back. */
export const DIFF_EDITOR_SELECTOR =
  "[data-diff-line-widget], [data-diff-anchor] [data-thread-editing], [data-diff-anchor] [data-diff-editor]";

/** `root.querySelector(DIFF_EDITOR_SELECTOR) !== null`. */
export function diffEditorOpen(root: ParentNode = document): boolean {
  return root.querySelector(DIFF_EDITOR_SELECTOR) !== null;
}

/** The layout probe: `diffEditorOpen(document)`. An editor open inside any
 *  diff counts, since Unified/Split rebuilds every one. */
export function lineComposerOpen(): boolean {
  return diffEditorOpen(document);
}

/** The whitespace probe: an editor is open in a diff a whitespace flip
 *  rebuilds. The composer wrapper's `data-diff-line-widget` and an anchor
 *  row's `data-diff-anchor` are "whitespace" exactly on a host with a
 *  whitespace mode (DiffContent's `whitespaceControl`), where an anchor row's
 *  comment edit, thread Reply or draft edit counts too; a diff without one
 *  ("layout") never changes with the setting. A listed comment's edit is no
 *  arm: its row is pinned to the list (painted-view.ts `placeComments`), so
 *  no flip unmounts it. ONE literal, read here directly (CommitComments'
 *  observer filter lists its attribute names). */
export function whitespaceComposerOpen(): boolean {
  return (
    document.querySelector(
      '[data-diff-line-widget="whitespace"], [data-diff-anchor="whitespace"] [data-thread-editing], [data-diff-anchor="whitespace"] [data-diff-editor]',
    ) !== null
  );
}

/** The Diff options sheet's helper line, on the working-tree staging hosts
 *  only (the read-only hosts have no staging for it to turn off), per side as
 *  WHITESPACE_STRIP_COPY. */
export const WHITESPACE_SHEET_STAGING_NOTE: Record<StagingSide, string> = {
  unstaged:
    "Line and hunk staging and discards are off while whitespace is hidden.",
  untracked:
    "Line and hunk staging and discards are off while whitespace is hidden.",
  staged: "Line and hunk unstaging is off while whitespace is hidden.",
};

export const WHITESPACE_ONLY_MESSAGE = "Only whitespace changed in this file";

export const SHOW_WHITESPACE_LABEL = "Show whitespace";
