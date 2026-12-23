import { headTrackingMatchesRow } from "@/lib/git/push-tracking";
import type { Branch, BranchHead, PrInfo } from "@/lib/git/types";
import { willPublish } from "./branch-sync-state";

/**
 * Which branch on origin does a push of the checked-out branch update? Null when
 * it updates none there or that isn't known, since a wrong number is worse than
 * none. `row` is the branch list's row of the same name; it counts only while it
 * tracks what the status says, because the list re-reads less often and a lagging
 * row still names the old upstream's branch. Where the answer is the branch's own
 * name it is a name match: someone else's same-repository request on that name
 * shows, because publishing the branch lands there. What this can't tell: an
 * origin with its own push refspecs or a separate push URL, where git lands the
 * push somewhere the app's routing fields don't name.
 */
export function originBranchOf(
  head: BranchHead,
  row: Branch | undefined,
): string | null {
  if (head.name === null) return null;
  const listed =
    row !== undefined && headTrackingMatchesRow(head, row) ? row : null;

  // Ahead of the bare destination: a gone upstream still carries one, while the
  // button there is Publish, which takes the named route.
  if (willPublish(head))
    return listed?.namedPushRemote === "origin"
      ? (listed.namedPushBranch ?? null)
      : null;

  // Needs no row, so a tracked branch whose bare push has a destination doesn't
  // wait for the list.
  if (head.pushRemote !== null && head.pushBranch !== null)
    return head.pushRemote === "origin" ? head.pushBranch : null;

  if (listed === null) return null;

  // The route refuses a plain local upstream, so a refusal is the everyday case
  // (it can also mean an unusable push remote); an unread route or another remote
  // is not.
  if (listed.upstreamRemote === ".")
    return listed.namedPushRefused === true ||
      listed.namedPushRemote === "origin"
      ? head.name
      : null;

  // The route answers origin's same name for an upstream that isn't a branch,
  // though the commits came from something else there.
  if (head.upstreamBranch === null) return null;

  if (listed.namedPushRemote !== "origin") return null;

  // A renamed copy's name is where the app's named push goes. Under any other name
  // the own one is a guess: the upstream may be the branch this was started from or
  // one it was pushed as, and nothing here tells which. Following it would show the
  // default branch's release request on every branch started from it.
  return listed.renamedFromUpstream
    ? (listed.namedPushBranch ?? null)
    : head.name;
}

/**
 * Which of `rows` are the open requests of `branch`, the answer of
 * {@link originBranchOf} for `head`? A fork's request never is. In two cases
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
  const named = rows.filter((pr) => pr.headRefName === branch);
  const own = named.filter((pr) => !pr.crossRepository);
  const untied =
    willPublish(head) ||
    (head.upstreamRemote === null && head.pushRemote === null);
  return untied && own.length < named.length ? [] : own;
}
