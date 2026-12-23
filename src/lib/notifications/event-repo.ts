import { normPath } from "@/lib/git/path";
import { repoIdentityUnmemoized } from "@/lib/git/repo-identity";

/** The identity of the repository at `repoPath` as a long run begins, for the
 *  notification it ends in: the folder can change hands meanwhile. Undefined when the
 *  read fails or finds no repository there, never a rejection. */
export async function repoIdAtStart(
  repoPath: string,
): Promise<string | undefined> {
  try {
    const id = await repoIdentityUnmemoized(repoPath);
    return normPath(id) === normPath(repoPath) ? undefined : id;
  } catch {
    return undefined;
  }
}
