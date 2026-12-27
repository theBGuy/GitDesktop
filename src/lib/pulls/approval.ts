import { FULL_OID_RE } from "@/lib/git/oid";
import type { LocalPr } from "./local";

// A local pull request's approval is for exactly one commit: it counts only while it is
// set, names a full object id, and the head branch is on that commit. Rust holds the same
// rule: `is_approved` and `approved_commit` in `src-tauri/src/local_prs.rs` for the hold
// after a fetch, `HeadApproval` in `src-tauri/src/git/ops.rs` for the merge. Change them
// together.

/** The two approval fields. Untrusted JSON: older builds and the MCP server write them. */
type ApprovalFields = Pick<LocalPr, "approved" | "approvedCommit">;

/** Whether the stored record is marked approved: any value but a missing, null or false
 *  one. The mark alone approves nothing; {@link approvalState} says what it is for. */
export function approvalIsSet(record: Pick<LocalPr, "approved">): boolean {
  const raw: unknown = record.approved;
  return raw !== undefined && raw !== null && raw !== false;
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

/** The commits list on screen; `newest` is null when the list is empty. */
export type ShownCommits =
  | { kind: "pending" }
  | { kind: "failed" }
  | { kind: "answered"; newest: string | null };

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

/** Whether the commits list ends in another commit than the tip, so one of the two is
 *  out of date. False while either is unknown, and for an empty list, which names none. */
export function listEndsElsewhere(tip: HeadTip, shown: ShownCommits): boolean {
  return (
    tip.kind === "at" &&
    shown.kind === "answered" &&
    shown.newest !== null &&
    shown.newest.toLowerCase() !== tip.commit
  );
}

export type ApproveHold = "checking" | "tip-failed" | "missing" | "list-failed";

/** Whether Approve may be pressed, and the commit a press records: only a tip that is also
 *  the newest commit listed on screen. `readInFlight` matters for an empty list alone,
 *  which can't show that it is older than the tip. */
export function approveGate(
  tip: HeadTip,
  shown: ShownCommits,
  readInFlight: boolean,
): { kind: "allow"; commit: string } | { kind: "held"; why: ApproveHold } {
  if (tip.kind === "checking") return { kind: "held", why: "checking" };
  if (tip.kind === "failed") return { kind: "held", why: "tip-failed" };
  if (tip.kind === "missing") return { kind: "held", why: "missing" };
  if (shown.kind === "pending") return { kind: "held", why: "checking" };
  if (shown.kind === "failed") return { kind: "held", why: "list-failed" };
  const mayMissTheTip =
    listEndsElsewhere(tip, shown) || (shown.newest === null && readInFlight);
  return mayMissTheTip
    ? { kind: "held", why: "checking" }
    : { kind: "allow", commit: tip.commit };
}

/** Whether the tip and the commits list have to be read again because one failed or they
 *  name different commits. A first read still running answers by itself. */
export function approveNeedsReread(tip: HeadTip, shown: ShownCommits): boolean {
  if (tip.kind === "failed") return true;
  if (tip.kind !== "at") return false;
  return shown.kind === "failed" || listEndsElsewhere(tip, shown);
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

/** `record` with no approval, or `record` itself when it holds none. The commit goes with
 *  the mark, so an older build that later sets the mark alone approves nothing. */
export function clearApproval(record: LocalPr): LocalPr {
  return approvalIsSet(record) || Object.hasOwn(record, "approvedCommit")
    ? { ...record, approved: false, approvedCommit: undefined }
    : record;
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
