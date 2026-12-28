/**
 * The one wording for each commit-level action that changes the working tree or
 * writes history. The History list, the commit detail view's ⋯ menu, Compare's
 * commit context menu, and a tag's Checkout all ask through these, so no route
 * can pose a different question than its twin. Prompts go through
 * `useConfirm.getState().ask(...)`.
 * Free of runtime imports so scripts/commit-confirms.test.mjs loads it under
 * Node's type stripping.
 */

const short = (hash: string) => hash.slice(0, 7);

/** Checking out a commit and checking out a tag land in the same detached HEAD,
 *  so both name their entity and share the explanation. */
export function checkoutDetachedConfirm(kind: "commit" | "tag", name: string) {
  return {
    title: `Check out ${kind} ${name}?`,
    body: `Your files move to that ${kind} and HEAD detaches, so you won't be on a branch. Switching back to a branch returns everything to normal, and commits you make while detached need a new branch to keep them.`,
    confirmLabel: `Check out ${kind}`,
  };
}

export const checkoutCommitConfirm = (hash: string) =>
  checkoutDetachedConfirm("commit", short(hash));

/** A silent checkout reads as a dead end (Compare flips to its detached-HEAD
 *  empty state with no acknowledgment), so every checkout route — commit or
 *  tag — reports success through this one template. */
const checkedOutDetached = (name: string, away: string) =>
  `Checked out ${name}${away} — HEAD is detached`;

/** `away` is `landedIn(repo).away`, read after the checkout. */
export function checkoutCommitSuccessToast(hash: string, away: string) {
  return checkedOutDetached(short(hash), away);
}

export function checkoutTagSuccessToast(tag: string, away: string) {
  return checkedOutDetached(tag, away);
}

/** What each op does, for its plain confirm. `branch` names the destination; a
 *  null name (status not yet read, or a detached HEAD) falls back to "the
 *  current branch". */
const OP_EFFECT: Record<
  MergeParentOp,
  (hash: string, branch: string | null) => string
> = {
  revert: (hash) =>
    `Creates a new commit that undoes what ${short(hash)} changed, so history keeps both and nothing already recorded is rewritten.`,
  "cherry-pick": (hash, branch) =>
    `Copies ${short(hash)} onto ${branch ?? "the current branch"} as a new commit and leaves the original where it is.`,
};

/** Where each op stops on a conflict: shared by the plain confirm and the
 *  merge-parent dialog, which both owe the user this warning. */
const OP_CONFLICT: Record<MergeParentOp, string> = {
  revert: "If it conflicts, the revert pauses in Changes for you to resolve.",
  "cherry-pick":
    "If it conflicts, the pick pauses in Changes for you to resolve.",
};

export const revertCommitConfirm = (hash: string) => ({
  title: `Revert commit ${short(hash)}?`,
  body: `${OP_EFFECT.revert(hash, null)} ${OP_CONFLICT.revert}`,
  confirmLabel: "Revert commit",
});

export const cherryPickCommitConfirm = (
  hash: string,
  branch: string | null,
) => ({
  title: `Cherry-pick commit ${short(hash)}?`,
  body: `${OP_EFFECT["cherry-pick"](hash, branch)} ${OP_CONFLICT["cherry-pick"]}`,
  confirmLabel: "Cherry-pick commit",
});

/** A cherry-pick that found its changes already on the branch. The full line is
 *  every route's wording and the merge-parent dialog's default; History's search
 *  results word it shorter and hand the dialog that instead. */
export const CHERRY_PICK_ALREADY_APPLIED =
  "Nothing to cherry-pick — these changes are already on this branch.";
export const CHERRY_PICK_ALREADY_APPLIED_SHORT =
  "Nothing to cherry-pick — already on this branch.";

/** A merge commit's revert or cherry-pick asks which parent is the mainline
 *  (git's `-m`) instead of the plain confirm above: without that choice git
 *  refuses the commit outright. */
export type MergeParentOp = "revert" | "cherry-pick";

/** The mainline choice in words, for every surface that offers it: Parent 1 is
 *  the side the merge was made on. */
export const MERGE_PARENT_DESCRIPTION =
  "A merge has more than one parent — choose which one counts as the mainline. Parent 1 is the usual choice.";

export const MERGE_PARENT_COPY: Record<
  MergeParentOp,
  { title: string; confirmLabel: string; nothingDone: string }
> = {
  revert: {
    title: "Revert merge commit",
    confirmLabel: "Revert commit",
    nothingDone: "nothing was reverted",
  },
  "cherry-pick": {
    title: "Cherry-pick merge commit",
    confirmLabel: "Cherry-pick commit",
    nothingDone: "nothing was cherry-picked",
  },
};

/** The merge-parent dialog's title and description for `hash`: the commit named
 *  like its plain confirm names it, the mainline choice, then the op's conflict
 *  warning (the plain confirm's effect sentence stays there; the dialog keeps to
 *  the choice). */
export const mergeParentPrompt = (op: MergeParentOp, hash: string) => ({
  title: `${MERGE_PARENT_COPY[op].title} ${short(hash)}`,
  body: `${MERGE_PARENT_DESCRIPTION} ${OP_CONFLICT[op]}`,
});

/** Compact form of the backend's batch-merge refusal (`RANGE_MERGE_REFUSAL`,
 *  src-tauri/src/git/ops.rs) for a disabled menu item's label, which carries its
 *  reason inline (no tooltip) and would otherwise widen the menu. The full
 *  sentence reaches users through the Rust error itself — no TS copy exists. */
export const RANGE_MERGE_ITEM_REASON = "includes a merge — pick it on its own";

/** The disabled-reason suffix while the log and status reads disagree: what's
 *  unpushed, and which commit is HEAD, are unknown until they agree again. */
export const HISTORY_REFRESHING_HINT = " (refreshing history…)";

/** Amend's menu-row reason, on the History menu and the commit detail ⋯ menu
 *  alike: only HEAD can be amended, and HEAD is unknown while the reads
 *  disagree, or for good while the log has never been read. */
export const AMEND_HOLD_HINT: Record<
  "refreshing" | "not-latest" | "log-unread",
  string
> = {
  refreshing: HISTORY_REFRESHING_HINT,
  "not-latest": " (latest commit only)",
  "log-unread": " (couldn't read the history)",
};

/** The same hold once the no-upstream count read has failed: which commits are
 *  unpushed stays unknown until it reads again. */
export const UNPUSHED_UNCHECKED_HINT =
  " (couldn't check which commits are pushed)";

/** The one spelling of a pushed commit's menu-row reason: Undo's and Edit
 *  dates' rows both say it. */
export const ALREADY_PUSHED_HINT = " (already pushed)";

/** Edit dates on an unpushed commit that Edit history's range doesn't cover
 *  (past its cap, or below a merge). */
export const EDIT_DATES_OUT_OF_RANGE_HINT =
  " (Edit history can't reach this commit)";

/** Menu-row reason while a merge/rebase/cherry-pick/revert is mid-flight —
 *  Edit history, Squash and Cherry-pick to branch all say it. */
export const OP_IN_PROGRESS_HINT = " (finish the operation in Changes first)";

/** Menu-row reason while a picked commit is one the loaded pages don't hold —
 *  Squash and Cherry-pick to branch both say it. */
export const PICK_NOT_LOADED_HINT =
  " (one of these commits isn't in the loaded list)";

/** A parentless commit has nothing to soft-reset to, so undo deletes the branch
 *  ref instead — the one undo that doesn't just re-stage in place. Scoped to the
 *  branch, never the repository: an orphan branch's first commit takes this path
 *  while the repository's history carries on elsewhere. */
export const UNDO_ROOT_COMMIT_CONFIRM = {
  title: "Undo this branch's first commit?",
  body: "This is the first commit on this branch, so undoing it deletes the branch's ref instead of moving it back. Your changes stay staged.",
  confirmLabel: "Undo first commit",
  confirmVariant: "destructive",
} as const;

/** Asked when a user close of Edit history would drop a plan it hasn't
 *  applied; the confirm host's Cancel keeps the dialog and every draft. */
export const EDIT_HISTORY_DISCARD_CONFIRM = {
  title: "Discard your unapplied edits?",
  body: "Closing Edit history discards the edits you haven't applied: rewords, squashes, fixups, edit stops, drops, reorders and date changes.",
  confirmLabel: "Discard edits",
  confirmVariant: "destructive",
} as const;

/** Which commit's parent went unread: Edit history's oldest planned commit, or
 *  the one commit the HEAD dialog changes. */
export type UnreadParentSubject = "oldest" | "this";

const UNREAD_PARENT_SUBJECT: Record<UnreadParentSubject, string> = {
  oldest: "The oldest commit's",
  this: "This commit's",
};

/** The one prompt, in Edit history and the HEAD Edit dates dialog alike, for a
 *  change that dates commits before their parents, or re-dates a commit whose
 *  parent's date couldn't be read (`unreadParent` names which). It warns and
 *  never blocks: git stores such dates as given. `confirmLabel` is the footer
 *  button's own label. */
export const datesBeforeParentConfirm = (
  count: number,
  confirmLabel: string,
  unreadParent: UnreadParentSubject | null = null,
) => {
  const lines: string[] = [];
  if (count === 1) lines.push("1 commit will be dated before its parent.");
  if (count > 1) {
    lines.push(`${count} commits will be dated before their parents.`);
  }
  if (unreadParent !== null) {
    lines.push(
      `${UNREAD_PARENT_SUBJECT[unreadParent]} parent date couldn't be read, so its new date may fall before its parent's.`,
    );
  }
  lines.push(
    count > 0
      ? "Git allows this; views sorted by date will list them out of order."
      : "Git allows this; views sorted by date would list the two out of order.",
  );
  return {
    title:
      count > 0
        ? "Rewrite with out-of-order dates?"
        : "Rewrite without checking the parent's date?",
    body: lines.join(" "),
    confirmLabel,
    confirmVariant: "default",
  } as const;
};

/** A date editor's primary hold while a re-dated commit waits on its parent's
 *  date, which decides whether it asks `datesBeforeParentConfirm`. */
export const PARENT_DATE_PENDING = "Reading the parent's date…";

/** The inline line under a commit whose new author date falls before its
 *  parent's (`parentLabel` is that date as shown), or whose parent's date
 *  couldn't be read (`parentLabel` null; `parentHash` null when even the
 *  parent's id is unknown). */
export const beforeParentNote = (
  parentHash: string | null,
  parentLabel: string | null,
) => {
  const parent = parentHash === null ? "" : ` ${parentHash.slice(0, 7)}`;
  return parentLabel === null
    ? `The date of its parent${parent} couldn't be read, so this date can't be checked against it.`
    : `Earlier than its parent${parent} (${parentLabel}). Git allows this; views sorted by date will list the two out of order.`;
};

/** The routes that write a commit's message into the commit box over whatever
 *  the user typed there. */
export type ReplacesMessageTrigger = "amend" | "undo";

const REPLACES_MESSAGE_BODY: Record<
  ReplacesMessageTrigger,
  (short: string) => string
> = {
  amend: (s) =>
    `Amending loads ${s}'s message into the commit box, replacing the title and description already in it. Cancel keeps them and doesn't start the amend.`,
  undo: (s) =>
    `Undoing ${s} loads its message into the commit box, replacing the title and description already in it. Cancel keeps them and doesn't undo the commit.`,
};

/** Asked right before a route writes `hash`'s message into the commit box. Names
 *  only the title and description: co-authors are left as they are. */
export const replacesMessageConfirm = (
  trigger: ReplacesMessageTrigger,
  hash: string,
) =>
  ({
    title: "Replace the message in your commit box?",
    body: REPLACES_MESSAGE_BODY[trigger](short(hash)),
    confirmLabel: "Replace message",
    confirmVariant: "destructive",
  }) as const;

/** Whether writing `message` into the commit box would lose typed text: the box
 *  holds something, and it isn't already that message. Titles compare fully
 *  trimmed; bodies only at the end: a loaded message's body is already
 *  trimmed, so a box whose body starts with whitespace it lacks asks first (a
 *  false prompt is the safe side). */
export function replacesTypedMessage(
  draft: { title: string; body: string },
  message: { subject: string; body: string },
): boolean {
  const title = draft.title.trim();
  const body = draft.body.trimEnd();
  if (title === "" && body === "") return false;
  return title !== message.subject.trim() || body !== message.body.trimEnd();
}
