import { validateRepo } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import { repoIdentityUnmemoized } from "@/lib/git/repo-identity";

/** The identity of the repository at `repoPath` as a long run begins, for the
 *  notification it ends in: the folder can change hands meanwhile. Undefined when a
 *  read fails or finds no repository of the folder's own there, never a rejection. */
export async function repoIdAtStart(
  repoPath: string,
): Promise<string | undefined> {
  try {
    const id = await repoIdentityUnmemoized(repoPath);
    if (normPath(id) === normPath(repoPath)) return undefined;
    // Git walks up, so a folder that lost its own `.git` inside another repository
    // answers with the enclosing one.
    const { root } = await validateRepo(repoPath);
    return normPath(root) === normPath(repoPath) ? id : undefined;
  } catch {
    return undefined;
  }
}
