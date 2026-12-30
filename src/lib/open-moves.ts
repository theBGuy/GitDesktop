import { peekRepoIdentity } from "@/lib/git/repo-identity";
import { norm } from "@/lib/repo-key";

// Which relocates still have records to move (repo-data-migration.ts makes the moves). A leaf
// module: the git api asks it, and the migration imports the git api.

export interface OpenMove {
  from: string;
  to: string;
}

/** The relocates that aren't over, each in here from its start to its last later try. Such a try
 *  acts only while its move is in here and leads where the try was going: it asks before every
 *  question to git and again right ahead of its first change to the store. A repository at the old
 *  place, and another relocate from there or to there, end a move for all its stores: what is
 *  under the old key can be another repository's by then. */
export const openMoves = new Set<OpenMove>();

/** Has the open moves follow a relocate, or end. One from the same old place takes along
 *  everything that is under its key. */
export function followRelocate(oldPath: string, newPath: string): void {
  for (const move of openMoves) {
    const isFrom = (path: string) => norm(move.from) === norm(path);
    if (isFrom(oldPath) || isFrom(newPath)) openMoves.delete(move);
    else if (norm(move.to) === norm(oldPath)) move.to = newPath;
  }
}

/** Whether a move to the repository of `repoPath` is open, so that its local pull requests can
 *  still be under the old key. While any is, the answer is no only for a repository that is known
 *  to be another one, or a worktree still known by a place that the repository has left again: a
 *  linked worktree can have no known identity yet, or the one that it had at the old place. It
 *  asks git nothing, and it doesn't tell the stores apart: with only the issues' move open, the
 *  answer is yes too. */
export function isMoveOpenTo(repoPath: string): boolean {
  const keyOf = (path: string) => norm(peekRepoIdentity(path) ?? path);
  const key = keyOf(repoPath);
  if (key === norm(repoPath)) return openMoves.size > 0;
  return [...openMoves].some(
    ({ from, to }) =>
      norm(to) === norm(repoPath) ||
      [keyOf(to), `${norm(to)}/.git`, `${norm(from)}/.git`].includes(key),
  );
}
