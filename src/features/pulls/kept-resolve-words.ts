import type { KeptHoldWhy, KeptResolve, KeptResume } from "@/lib/git/api";
import type { LocalPr } from "@/lib/pulls/local";
import { formatRelativeTime, parseableDate } from "@/lib/time";

export const KEPT_RESOLVES_TITLE = "Unfinished conflict resolutions";

export const KEPT_RESOLVES_INTRO =
  "These merges and updates aren't finished, and no open local pull request carries them on. Your branches stay as they are until you finish one.";

/** The held reason and the note while the last re-read of the list failed. */
export const STALE_LIST =
  "GitDesktop couldn't read this list again, so it may be out of date.";

export const FOLDER_GONE_REASON = "Its folder is gone";

export const IN_PROGRESS_ONLY =
  "It isn't finished yet, and nothing in it is in conflict or changed.";

const TAKE_OUT = " Open the folder to take out what you need.";

const countOf = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;
const filesOf = (n: number) => countOf(n, "file", "files");

export const keptLineText = (n: number) =>
  countOf(
    n,
    "unfinished conflict resolution",
    "unfinished conflict resolutions",
  );

export const keptTitle = (row: KeptResolve) =>
  row.label || row.messageLine || "Unfinished merge or update";

/** The date a row shows, or null when none of its two can be read. */
export function keptDate({
  startedAt,
  folderSince,
}: KeptResolve): { lead: string; at: string } | null {
  switch (true) {
    case startedAt !== null && parseableDate(startedAt):
      return { lead: "Started", at: startedAt };
    case folderSince !== null && parseableDate(folderSince):
      return { lead: "Folder from", at: folderSince };
    default:
      return null;
  }
}

/** By the date shown, newest first, and those without one last. git lists them by random ids. */
export function newestFirst(rows: KeptResolve[]): KeptResolve[] {
  const timeOf = (row: KeptResolve) => {
    const date = keptDate(row);
    return date ? new Date(date.at).getTime() : Number.NEGATIVE_INFINITY;
  };
  return [...rows].sort((a, b) => {
    const [at, bt] = [timeOf(a), timeOf(b)];
    if (at !== bt) return at > bt ? -1 : 1;
    if (a.worktreeId === b.worktreeId) return 0;
    return a.worktreeId < b.worktreeId ? -1 : 1;
  });
}

/** The facts of a row's second line, after its date. */
export function keptFacts(row: KeptResolve): string[] {
  const { conflicts, edited, commitCount } = row;
  return [
    conflicts.length > 0 && `${filesOf(conflicts.length)} in conflict`,
    conflicts.length === 0 &&
      edited.length > 0 &&
      `${filesOf(edited.length)} changed`,
    commitCount > 0 &&
      `${countOf(commitCount, "commit", "commits")} on no branch`,
    row.isFolderGone && "folder is gone",
    row.unread !== null && "can't be checked in full",
  ].filter((fact) => fact !== false);
}

export const mergedCount = (n: number) => filesOf(n);

const hasChangedFiles = ({ conflicts, edited, merged }: KeptResolve) =>
  conflicts.length + edited.length + merged.length > 0;

/** Only for a folder that was read whole: an empty list proves nothing about another. */
export const isInProgressOnly = (row: KeptResolve) =>
  row.inProgress &&
  !row.isFolderGone &&
  row.unread === null &&
  !hasChangedFiles(row);

/** Why Continue is held, without {@link TAKE_OUT}. */
const HOLD_WORDS: Record<KeptHoldWhy, (branch: string | null) => string> = {
  noRecord: () =>
    "GitDesktop can't tell which merge or update this folder belongs to, so it can't finish it.",
  // Also where all of it may be there and nothing proves it, as in a squash that the user committed.
  ended: () =>
    "GitDesktop can't confirm that this folder still holds the whole merge or update, so it won't finish it.",
  unproven: () =>
    "GitDesktop can't match this folder to its entry in the operation history, and it won't guess.",
  branchGone: (branch) =>
    `${branch ?? "One of its branches"} no longer exists, so this can't be finished.`,
  branchMoved: (branch) =>
    `${branch ?? "One of its branches"} has moved to another commit since this stopped, so it can't be finished as it is.`,
  folderGone: () => "Its folder is gone, so there is nothing to continue.",
  unread: () =>
    "GitDesktop couldn't read everything it needs to carry this on.",
};

/** Why a row can't be carried on, or null. A merge of no known kind can't either. */
export function keptHold(row: KeptResolve): string | null {
  const { resume, resumeHold, isFolderGone } = row;
  const { why, branch } = ((): {
    why: KeptHoldWhy | null;
    branch: string | null;
  } => {
    const isUnknown =
      resume === null || (resume.kind === "merge" && resume.strategy === null);
    switch (true) {
      // Ahead of any other reason, since those send the user to the folder.
      case isFolderGone:
        return { why: "folderGone", branch: null };
      case resumeHold !== null:
        return resumeHold;
      default:
        return { why: isUnknown ? "unproven" : null, branch: null };
    }
  })();
  if (why === null) return null;
  const words = HOLD_WORDS[why](branch);
  return why === "folderGone" || why === "unread" ? words : words + TAKE_OUT;
}

/** Above every reason in `unread`, a folder that was read whole included. It gives no way out: only
 *  the reason knows whether the folder is the checkout's own to delete. */
export const UNREAD_NOTE =
  "GitDesktop can't be sure that it is safe to remove this, so it won't.";

export const resumeNote = ({ head, base }: KeptResume) =>
  `Continue makes a local pull request for ${head} → ${base} again and opens it in the conflict editor.`;

/** The Remove question's paragraphs: what goes, by group, then what stays. */
export function removeQuestion(row: KeptResolve, now: number): string[] {
  const { conflicts, edited, merged, ignored, commits, commitCount } = row;
  const started =
    row.startedAt && parseableDate(row.startedAt)
      ? `, started ${formatRelativeTime(row.startedAt, now)}`
      : "";
  const [only] = commits;
  const losses = [
    conflicts.length > 0 && `${filesOf(conflicts.length)} in conflict`,
    edited.length > 0 && `${filesOf(edited.length)} changed or new`,
    merged.length > 0 && `${filesOf(merged.length)} as the merge left them`,
    ignored.length > 0 &&
      `${countOf(ignored.length, "file or folder", "files or folders")} ignored by Git`,
    commitCount === 1 &&
      `1 commit that no branch has${only ? `: ${shortId(only.id)} ${only.subject}` : ""}`,
    commitCount > 1 && `${commitCount} commits that no branch has`,
  ].filter((loss) => loss !== false);
  const lead = (() => {
    const isListed = losses.length > 0;
    if (row.isFolderGone)
      return `What Git still keeps of it is deleted for good${isListed ? ":" : "."}`;
    return `Its folder is deleted for good${isListed ? ", with this work in it:" : "."}`;
  })();
  return [
    `${keptTitle(row)}${started}. ${lead}`,
    ...losses,
    // It names no work, so it is no item of the list above.
    ...(losses.length === 0 && isInProgressOnly(row) ? [IN_PROGRESS_ONLY] : []),
    "Your branches are not affected. This cannot be undone.",
  ];
}

export const shortId = (id: string) => id.slice(0, 7);

export const REMOVE_CHANGED =
  "Nothing was removed: this folder changed after the list was last read. Look at what is in it now, then decide.";
/** {@link REMOVE_CHANGED} where the row isn't the one on screen. */
export const removeChangedElsewhere = (title: string) =>
  `Nothing was removed: the folder of “${title}” changed after the list was last read.`;
export const REMOVE_IN_USE =
  "Nothing was removed: a merge or update may be using this folder right now. Try again once it has ended.";
/** {@link REMOVE_IN_USE} where the row isn't the one on screen. */
export const removeInUseElsewhere = (title: string) =>
  `Nothing was removed: a merge or update may be using the folder of “${title}” right now. Try again once it has ended.`;
export const removeVanished = (title: string) =>
  `“${title}” is no longer in this list, and nothing was removed.`;
/** The line below an error that the row isn't on screen for. */
export const removeFailedElsewhere = (title: string) =>
  `Removing “${title}” failed.`;
/** {@link removeFailedElsewhere} for Continue. */
export const continueFailedElsewhere = (title: string) =>
  `Continuing “${title}” failed.`;

export const continueChanged = (title: string) =>
  `Nothing was continued: “${title}” changed after you opened the list. Check it, then try again.`;
export const continueVanished = (title: string) =>
  `Nothing was continued: “${title}” is no longer in this list.`;

/** A row in {@link TAKEN_WORDS} where it is on screen, and {@link theResolution} elsewhere. */
export const THIS_RESOLUTION = "this conflict resolution";
export const theResolution = (title: string) =>
  `the conflict resolution “${title}”`;
const stillHas = (
  { title, status }: Pick<LocalPr, "title" | "status">,
  row: string,
) =>
  `The ${status} pull request “${title}” still has ${row}, so no new one was made.`;
/** By the status of the record that has the work. */
export const TAKEN_WORDS: Record<
  LocalPr["status"],
  (by: Pick<LocalPr, "title" | "status">, row: string) => string
> = {
  open: (_, row) =>
    `A local pull request has ${row} by now, so no new one was made.`,
  closed: (by, row) => `${stillHas(by, row)} Reopen it to go on.`,
  merged: stillHas,
};

/** Why a pair that the clean-up would end at once wasn't carried on. */
export const SETTLED_WORDS: Record<
  "merged" | "closed",
  (head: string, base: string) => string
> = {
  merged: (head, base) =>
    `${head} is already part of ${base}, so a pull request for them would be marked merged at once. Nothing was written.${TAKE_OUT}`,
  closed: (head) => HOLD_WORDS.branchGone(head) + TAKE_OUT,
};
/** {@link SETTLED_WORDS} where the row isn't the one on screen. */
export const notContinuedElsewhere = (title: string, why: string) =>
  `“${title}” wasn't continued: ${why}`;

export const CONTINUE_TITLE: Record<KeptResume["kind"], string> = {
  merge: "Continue this merge",
  update: "Continue this update",
};

const TEXT_USE: Record<"update" | NonNullable<KeptResume["strategy"]>, string> =
  {
    squash:
      "Its title and description become the message of the squash commit. The old ones are not stored with the merge.",
    merge: "Its title and description become the message of the merge commit.",
    rebase:
      "A rebase keeps the message of each commit, so the title and description are for the pull request alone.",
    update: "The title and description are for the pull request alone.",
  };

/** In the place of {@link TEXT_USE} for a merge that the user committed in the folder, and a squash
 *  that an earlier finish did, with nothing left to commit. */
const ALL_COMMITTED =
  "The merge is already committed in the folder and keeps the message it has there, so the title and description are for the pull request alone.";

/** For such a merge with more to commit, which the finish puts into a commit of its own. A squash
 *  has none of these: its finish amends that commit, under the new message. */
const OWN_COMMIT =
  " A commit that was already made in the folder keeps its own message.";

export function continueIntro(
  row: KeptResolve,
  { strategy, base, head }: KeptResume,
): string {
  const isCommitted =
    (strategy === "merge" || strategy === "squash") &&
    !row.inProgress &&
    row.commitCount > 0;
  const textUse = ((): string => {
    switch (true) {
      case isCommitted && !hasChangedFiles(row):
        return ALL_COMMITTED;
      case isCommitted && strategy === "merge":
        return TEXT_USE.merge + OWN_COMMIT;
      default:
        return TEXT_USE[strategy ?? "update"];
    }
  })();
  return `GitDesktop makes a local pull request for ${head} → ${base} again and opens it in the conflict editor. ${textUse}`;
}

/** What the two fields start with: a plain merge has the text it was started with. */
export function continuePrefill({
  strategy,
  message,
  suggestedTitle,
}: KeptResume): { title: string; body: string } {
  if (strategy !== "merge" || !message)
    return { title: suggestedTitle ?? "", body: "" };
  const [title, ...rest] = message.split(/\r?\n/);
  return { title, body: rest.join("\n").replace(/^(?:[^\S\n]*\n)+/, "") };
}
