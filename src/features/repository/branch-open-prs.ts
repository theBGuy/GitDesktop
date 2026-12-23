import type { BranchHead, PrInfo } from "@/lib/git/types";

/**
 * The open pull requests in `rows` (origin's, looked up by head name) that belong
 * to the checked-out branch, in the order given. The question, asked in order:
 * which branch on origin do this branch's commits belong to? A shared name alone
 * doesn't answer it, and a doubtful answer returns none, since a wrong number is
 * worse than none.
 */
export function openPrsOfHead(rows: PrInfo[], head: BranchHead): PrInfo[] {
  const { name, upstreamRemote, upstreamBranch, pushRemote } = head;
  const own = rows.filter((pr) => !pr.crossRepository);

  // It follows a branch on origin: that branch's requests are its own, whatever
  // else shares the local name (a renamed copy follows the old name).
  if (upstreamRemote === "origin" && upstreamBranch !== null) {
    const followed = own.filter((pr) => pr.headRefName === upstreamBranch);
    if (followed.length > 0) return followed;
  }

  // Its commits go to another repository: by its push remote, or with no push
  // destination known, by the same-named branch it tracks there.
  const goesElsewhere =
    pushRemote !== null
      ? pushRemote !== "origin"
      : upstreamRemote !== null &&
        upstreamRemote !== "origin" &&
        upstreamBranch === name;
  if (goesElsewhere) return [];

  // Nothing ties it to origin while a fork has a request under this name: a
  // checked-out fork request can track a bare URL, which reads as unpublished.
  const tiedToOrigin =
    upstreamBranch !== null &&
    (upstreamRemote === "origin" || pushRemote === "origin");
  if (!tiedToOrigin && own.length < rows.length) return [];

  return own;
}
