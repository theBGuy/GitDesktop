import { headTrackingMatchesRow } from "@/lib/git/push-tracking";
import { isSessionBranchName } from "@/lib/git/ref-name";
import type { Branch, BranchHead, PrInfo } from "@/lib/git/types";
import { willPublish } from "./branch-sync-state";

/**
 * Which branch on origin does a push of the checked-out branch update? Null when
 * it updates none there or that isn't known, since a wrong number is worse than
 * none. A kept-local branch, which the app never pushes, answers at most its own
 * name. `row` is the branch list's row of the same name; its Keep local mark
 * apart, it counts only while it tracks what the status says, because the list
 * re-reads less often and a lagging row still names the old upstream's branch.
 * Where the answer is the branch's own name it is a name match: someone else's
 * same-repository request on that name shows, because publishing the branch would
 * land there. What this can't tell: an origin with its own push refspecs or a
 * separate push URL, where git lands the push somewhere the app's routing fields
 * don't name.
 */
export function originBranchOf(
  head: BranchHead,
  row: Branch | undefined,
): string | null {
  // The app refuses every push of or to an agent session's branch.
  if (head.name === null || isSessionBranchName(head.name)) return null;
  const listed =
    row !== undefined && headTrackingMatchesRow(head, row) ? row : null;

  // Ahead of the bare destination: a gone upstream still carries one, while the
  // button there is Publish, which takes the named route.
  if (willPublish(head))
    return listed?.namedPushRemote === "origin"
      ? (listed.namedPushBranch ?? null)
      : null;

  // On origin only. The own name needs no row, so the everyday branch doesn't wait
  // for the list. Another name does, since only the list carries the Keep local
  // mark: the app refuses every push of a kept-local branch, so its own name counts
  // instead. An agent session's branch there is never the answer.
  if (head.pushRemote !== null && head.pushBranch !== null) {
    if (head.pushRemote !== "origin") return null;
    if (head.pushBranch === head.name || row?.keepLocal) return head.name;
    return row !== undefined && !isSessionBranchName(head.pushBranch)
      ? head.pushBranch
      : null;
  }

  if (listed === null) return null;

  // A name match, though git's bare push goes to the local branch instead. The
  // route refuses a plain local upstream, so a refusal is the everyday case (it
  // can also mean an unusable push remote); an unread route or another remote is
  // not.
  if (listed.upstreamRemote === ".")
    return listed.namedPushRefused === true ||
      listed.namedPushRemote === "origin"
      ? head.name
      : null;

  // The route answers origin's same name for an upstream that isn't a branch,
  // though the commits came from something else there.
  if (head.upstreamBranch === null) return null;

  if (listed.namedPushRemote !== "origin") return null;

  // A renamed copy's old name counts only where the status reports git refusing the
  // bare push, which otherwise may land on the own name. push.default=nothing reports
  // no refusal either, so the old name goes unshown there, though the branch's menu
  // still pushes to it. A kept-local branch is never pushed, and the menu Push opens
  // over a name mismatch never offers the remote's default branch, so a row that
  // calls it the old name lags. Otherwise the own name is a guess: the upstream may
  // be only the branch this one was started from, whose requests aren't this one's.
  return listed.renamedFromUpstream &&
    !listed.keepLocal &&
    head.pushNameMismatch &&
    head.upstreamIsRemoteDefault !== true
    ? (listed.namedPushBranch ?? null)
    : head.name;
}

/**
 * Which of `rows` are the open requests of `branch`, the answer of
 * {@link originBranchOf} for `head`? A row in any other state counts for
 * nothing, since the forge's open list can lag the state a row already reports.
 * A fork's request never is one of the branch's. In two cases
 * a fork's request on that name also makes every row doubtful, so none count: a
 * publishing branch (no upstream, or a gone one) and a local upstream with no
 * bare destination. A fork request checked out without edit access reads as the
 * first with its route to origin, and as the second, its route refused, once it
 * is given a local upstream.
 */
export function openPrsOn(
  rows: PrInfo[],
  branch: string,
  head: BranchHead,
): PrInfo[] {
  const named = rows.filter(
    (pr) => pr.state === "OPEN" && pr.headRefName === branch,
  );
  const own = named.filter((pr) => !pr.crossRepository);
  const untied =
    willPublish(head) ||
    (head.upstreamRemote === null && head.pushRemote === null);
  return untied && own.length < named.length ? [] : own;
}
