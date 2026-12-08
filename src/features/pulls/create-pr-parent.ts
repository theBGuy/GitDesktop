import { queryOptions } from "@tanstack/react-query";
import { presentError } from "@/lib/error-summary";
import * as api from "@/lib/git/api";

/** Base options for the parent target: fetch `upstream` (like
 *  useUpdateFromUpstream), then read the local upstream refs and the parent's
 *  default branch. A failed fetch still yields whatever upstream refs are
 *  already local, so the picker stays usable — the error surfaces inline.
 *  Shared by the Create dialog's picker and its generation run. */
export function createPrParentBranchesOptions(repoPath: string) {
  return queryOptions({
    queryKey: ["repo", repoPath, "create-pr-parent-branches"] as const,
    queryFn: async () => {
      let fetchError: string | null = null;
      try {
        await api.gitFetchRemote(repoPath, "upstream");
      } catch (e) {
        // Keep going with the refs already on disk; report the fetch failure as
        // one line, since it renders inline under the picker.
        fetchError = presentError(e).summary;
      }
      const remoteBranches = await api.gitRemoteBranches(repoPath);
      const upstreamNames = remoteBranches
        .filter((b) => b.remote === "upstream")
        .map((b) => b.name);
      let defaultBase = "";
      try {
        defaultBase = await api.gitRemoteDefaultBranch(repoPath, "upstream");
      } catch {
        // Fall back to the first upstream ref; the picker stays usable.
      }
      return { names: upstreamNames, defaultBase, fetchError };
    },
    staleTime: 30_000,
    // The fetch's failure is already absorbed above, so offline must run through
    // to the local refs rather than park on the default "online" mode.
    networkMode: "always",
    // query-core defaults this off under "always". "always", not true: even
    // inside the staleTime, a reconnect re-runs the fetch so an offline
    // fetchError doesn't outlive the outage.
    refetchOnReconnect: "always",
  });
}

/** The parent's default base: its default branch, else its first branch. */
export function parentDefaultBase(
  parent: { names: readonly string[]; defaultBase: string } | undefined,
): string {
  return parent?.defaultBase || parent?.names[0] || "";
}

/** The parent target's re-seed: the parent's default when the current base is
 *  empty, or names no parent branch and no preset ref is selected; null when
 *  the current base stands. The dialog sets the field whenever this fires, an
 *  equal value included: the set re-runs the form's validator. */
export function parentTargetBase(input: {
  base: string;
  parentNames: readonly string[];
  parentBase: string;
  presetActive: boolean;
}): string | null {
  const { base, parentNames, parentBase, presetActive } = input;
  return !base || (!parentNames.includes(base) && !presetActive)
    ? parentBase
    : null;
}
