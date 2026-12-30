import { FULL_OID_RE } from "@/lib/git/oid";
import type { LocalPr } from "./local";

// A local pull request's approval is for exactly one commit: it counts only while its mark
// is `true`, it names a full object id, and the head branch is on that commit. Rust holds
// the same rule: `is_approved` and `approved_commit` in `src-tauri/src/local_prs.rs` for the
// hold after a fetch, `HeadApproval` in `src-tauri/src/git/ops.rs` for the merge. Change
// them together.

/** The two approval fields. Untrusted JSON: older builds and the MCP server write them. */
type ApprovalFields = Pick<LocalPr, "approved" | "approvedCommit">;

/** Whether the stored record is marked approved: exactly `true`, since a merge rests on it
 *  and the app writes no other value for an approval. The mark alone approves nothing;
 *  {@link approvalState} says what it is for. */
export function approvalIsSet(record: Pick<LocalPr, "approved">): boolean {
  const raw: unknown = record.approved;
  return raw === true;
}

/** `value` as a full object id in lowercase, as git prints one, or null. */
function fullId(value: unknown): string | null {
  return typeof value === "string" && FULL_OID_RE.test(value)
    ? value.toLowerCase()
    : null;
}

/** The commit the head branch is on, as far as it is known. */
export type HeadTip =
  | { kind: "checking" }
  | { kind: "failed" }
  | { kind: "missing" }
  | { kind: "at"; commit: string };

/** The tip command's answer; null means there is no such local branch. */
export function headTipOf(
  answer: unknown,
): Exclude<HeadTip, { kind: "checking" }> {
  if (answer === null) return { kind: "missing" };
  const commit = fullId(answer);
  return commit === null ? { kind: "failed" } : { kind: "at", commit };
}

/** The commits list on screen. An empty one names no commit, so it can't show whether it is
 *  older than the tip: `tipInBase` is git's own answer to whether the base holds the tip.
 *  One whose refresh failed still shows its rows: `newest` is null when it has none, and
 *  `tipAhead` then says git counted a commit on the tip that the base lacks. */
export type ShownCommits =
  | { kind: "pending" }
  | { kind: "failed"; newest: string | null; tipAhead: boolean }
  | { kind: "listed"; newest: string }
  | { kind: "empty"; tipInBase: "checking" | "failed" | "yes" | "no" };

/** What a record's approval is worth against the head's tip. `commit` is the approved
 *  one, lowercased. */
export type ApprovalState =
  | { kind: "none" }
  | { kind: "unnamed" }
  | { kind: "checking"; commit: string }
  | { kind: "unreadable"; commit: string; missing: boolean }
  | { kind: "changed"; commit: string }
  | { kind: "current"; commit: string };

/** Never reads `status`: a caller keeps its own check that the record is open. An approval
 *  that names no commit is `unnamed` whatever the tip, so it never waits for a read. */
export function approvalState(
  record: ApprovalFields,
  tip: HeadTip,
): ApprovalState {
  if (!approvalIsSet(record)) return { kind: "none" };
  const commit = fullId(record.approvedCommit);
  if (commit === null) return { kind: "unnamed" };
  switch (tip.kind) {
    case "checking":
      return { kind: "checking", commit };
    case "failed":
      return { kind: "unreadable", commit, missing: false };
    case "missing":
      return { kind: "unreadable", commit, missing: true };
    case "at":
      return { kind: tip.commit === commit ? "current" : "changed", commit };
  }
}

/** Whether the Approve control and the badge show the approval: an unknown tip is not a
 *  changed one, so the stored approval stays on screen until the tip says otherwise. */
export function approvalReadsPressed(state: ApprovalState): boolean {
  return (
    state.kind === "current" ||
    state.kind === "checking" ||
    state.kind === "unreadable"
  );
}

/** Whether the commits list contradicts the tip, so one of the two is out of date: it ends
 *  in another commit or is empty over a tip the base doesn't hold, also after a failed
 *  refresh. False while either is unknown, and while an empty list's own check is. */
export function listEndsElsewhere(tip: HeadTip, shown: ShownCommits): boolean {
  if (tip.kind !== "at") return false;
  switch (shown.kind) {
    case "listed":
      return shown.newest.toLowerCase() !== tip.commit;
    case "failed":
      return shown.newest === null
        ? shown.tipAhead
        : shown.newest.toLowerCase() !== tip.commit;
    case "empty":
      return shown.tipInBase === "no";
    default:
      return false;
  }
}

export type ApproveHold = "checking" | "tip-failed" | "missing" | "list-failed";

/** Whether Approve may be pressed, and the commit a press records: only a tip that is also
 *  the newest commit listed on screen, or, under an empty list, one the base holds. */
export function approveGate(
  tip: HeadTip,
  shown: ShownCommits,
): { kind: "allow"; commit: string } | { kind: "held"; why: ApproveHold } {
  if (tip.kind === "checking") return { kind: "held", why: "checking" };
  if (tip.kind === "failed") return { kind: "held", why: "tip-failed" };
  if (tip.kind === "missing") return { kind: "held", why: "missing" };
  if (shown.kind === "pending") return { kind: "held", why: "checking" };
  if (shown.kind === "failed") return { kind: "held", why: "list-failed" };
  if (listEndsElsewhere(tip, shown)) return { kind: "held", why: "checking" };
  if (shown.kind === "empty" && shown.tipInBase !== "yes")
    return {
      kind: "held",
      why: shown.tipInBase === "failed" ? "list-failed" : "checking",
    };
  return { kind: "allow", commit: tip.commit };
}

/** Whether the tip and the commits list have to be read again because a read failed (an
 *  empty list's own check included) or the two contradict each other. A first read still
 *  running answers by itself. */
export function approveNeedsReread(tip: HeadTip, shown: ShownCommits): boolean {
  if (tip.kind === "failed") return true;
  if (tip.kind !== "at") return false;
  return (
    shown.kind === "failed" ||
    (shown.kind === "empty" && shown.tipInBase === "failed") ||
    listEndsElsewhere(tip, shown)
  );
}

/** Why Approve is held. Merge reads the first three too, so both say the same words. */
export const APPROVAL_HOLD_TEXT: Record<
  ApproveHold,
  (head: string, base: string) => string
> = {
  checking: (head) => `Checking ${head} for new commits…`,
  "tip-failed": (head) =>
    `Couldn't read ${head}'s latest commit, so approving and merging have to wait.`,
  missing: (head) =>
    `${head} is not a local branch, so there is nothing to approve or merge.`,
  "list-failed": (head, base) =>
    `Couldn't compare ${head} with ${base}, so approving has to wait.`,
};

/** `record` approved for `commit`, a full object id. */
export function setApproval(record: LocalPr, commit: string): LocalPr {
  return { ...record, approved: true, approvedCommit: commit };
}

/** `record` with no approval, or `record` itself when it holds nothing of one. An odd mark
 *  goes too, and the commit goes with any mark, so an older build that takes the odd one for
 *  an approval, or later sets the mark alone, approves nothing. Rust's repair of a damaged
 *  file (`src-tauri/src/local_prs.rs`) drops the same things: change both. */
export function clearApproval(record: LocalPr): LocalPr {
  const raw: unknown = record.approved;
  const unmarked = raw === undefined || raw === null || raw === false;
  return unmarked && !Object.hasOwn(record, "approvedCommit")
    ? record
    : { ...record, approved: false, approvedCommit: undefined };
}

/** A store's entries with no approval under any key, for where memory stands in for the file:
 *  another window can have been withdrawing one as it stopped. A key without one keeps its very
 *  value. The store is untrusted JSON, so an odd entry stays as it is. */
export function withoutApprovals(
  entries: Array<[key: string, value: unknown]>,
): Array<[key: string, value: unknown]> {
  return entries.map(([key, list]) => {
    if (!Array.isArray(list)) return [key, list];
    const next = list.map((pr: unknown) =>
      typeof pr === "object" && pr !== null ? clearApproval(pr as LocalPr) : pr,
    );
    return [key, next.some((pr, i) => pr !== list[i]) ? next : list];
  });
}

export interface ApprovalLinePart {
  kind: "text" | "branch" | "commit";
  text: string;
}

/** The line that asks for a new approval, or null when none is due. Its markup and Merge's
 *  reason are both built from these parts, joined with nothing between them. */
export function approvalLineParts(
  state: ApprovalState,
  head: string,
): ApprovalLinePart[] | null {
  switch (state.kind) {
    case "changed":
      return [
        { kind: "branch", text: head },
        { kind: "text", text: " changed after " },
        { kind: "commit", text: state.commit.slice(0, 7) },
        { kind: "text", text: " was approved. Approve again to merge." },
      ];
    case "unnamed":
      return [
        {
          kind: "text",
          text: "This approval doesn't say which commit it was for. Approve again to merge.",
        },
      ];
    default:
      return null;
  }
}
