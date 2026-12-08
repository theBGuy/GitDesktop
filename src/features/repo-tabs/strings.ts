// Every string the repository tab strip shows. The owner reviews these as one
// table, so each is spelled once here and imported. The palette labels are
// repeated as literals in src/lib/hotkeys/registry.ts, whose rows must stay
// plain literals (scripts/zoom-steps.test.mjs lexes them).

export const TAB_STRIP_LABEL = "Tab strip";
export const closeTabLabel = (name: string) => `Close tab: ${name}`;
export const PLUS_LABEL = "Open a repository in a new tab";
export const KEEP_TEXT = "Keep";
export const keepLabel = (name: string) => `Keep ${name} as a tab`;
export const provisionalSlotText = (name: string) =>
  `${name}, open, not kept as a tab`;
export const OPEN_IN_NEW_TAB = "Open in new tab";
export const ADD_TO_TABS = "Add to tabs";
export const CLOSE_TAB = "Close tab";
export const moreTabsText = (n: number) => `${n} more`;
export const moreTabsLabel = (n: number) => `${n} more tabs`;
export const CLOSE_OTHER_TABS = "Close other tabs";
export const MOVE_LEFT = "Move left";
export const MOVE_RIGHT = "Move right";
export const MISSING_FOLDER =
  "This folder is missing. Close the tab, or open it again once the folder is back.";
export const NEXT_REPO_TAB = "Next repository tab";
export const PREVIOUS_REPO_TAB = "Previous repository tab";
export const goToRepoTabLabel = (n: number) => `Go to repository tab ${n}`;
export const ADD_REPO_TO_TABS = "Add repository to tabs";
export const CLOSE_REPO_TAB = "Close repository tab";
export const OPEN_REPO_IN_NEW_TAB = "Open repository in new tab…";
export const CLOSE_OTHER_REPO_TABS = "Close other repository tabs";
export const MOVE_REPO_TAB_LEFT = "Move repository tab left";
export const MOVE_REPO_TAB_RIGHT = "Move repository tab right";
export const MOVE_LEFT_FIRST = "Move left (already first)";
export const MOVE_RIGHT_LAST = "Move right (already last)";
export const CLOSE_OTHER_TABS_NONE = "Close other tabs (no other tabs)";
export const OPEN_IN_NEW_TAB_HELD = "Open in new tab (a repository is opening)";
export const addTabFailedTitle = (name: string) =>
  `Couldn't add ${name} as a tab`;
export const ADD_TO_TABS_CHECKING = "Add to tabs (checking)";
export const TAB_CHANGE_NOT_SAVED =
  "Couldn't save the tab change. The tabs are back as they were.";
export const stillAddingNotice = (name: string) =>
  `Still adding ${name} as a tab. It will appear once it is saved.`;
export const opensInWorktreeLabel = (worktree: string) =>
  `Opens in worktree ${worktree}`;
export const worktreeLabel = (worktree: string) => `Worktree ${worktree}`;
export const changedFilesLabel = (n: number) =>
  n === 1 ? "1 changed file" : `${n} changed files`;
export const unreadNotificationsLabel = (n: number) =>
  n === 1 ? "1 unread notification" : `${n} unread notifications`;
export const tasksFinishedLabel = (n: number) =>
  n === 1 ? "Task finished" : `${n} tasks finished`;
/** The 8 is HIDDEN_TAB_WATCH_CAP (src/lib/repo-tabs/watch.ts); a test pins it. */
export const NOT_WATCHED = "Not watched in the background (more than 8 tabs)";
/** The dot's text: its unread rows, then its finished tasks; null for no dot. */
export function tabDotText(
  unread: number,
  tasksFinished: number,
): string | null {
  const parts = [
    ...(unread > 0 ? [unreadNotificationsLabel(unread)] : []),
    ...(tasksFinished > 0 ? [tasksFinishedLabel(tasksFinished)] : []),
  ];
  return parts.length === 0 ? null : parts.join(", ");
}
/** A tab's marks as one description: the count (above 0), then the dot's text;
 *  null when it shows neither. */
export function tabMarksText(
  mark: { count: number | null; unread: number; tasksFinished: number } | null,
): string | null {
  if (mark === null) return null;
  const dot = tabDotText(mark.unread, mark.tasksFinished);
  const parts = [
    ...(mark.count !== null && mark.count > 0
      ? [changedFilesLabel(mark.count)]
      : []),
    ...(dot === null ? [] : [dot]),
  ];
  return parts.length === 0 ? null : parts.join(", ");
}
/** Spoken through `announceApp` when a tab changes repository; never a toast. */
export const retargetedNotice = (from: string, to: string) =>
  `The ${from} tab now shows ${to}.`;
