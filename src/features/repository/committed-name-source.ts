import type { QueryClient } from "@tanstack/react-query";
import { awaitQueryInput, type InputWait } from "@/lib/ai/generate-inputs";
import {
  branchAheadOptions,
  branchesOptions,
  defaultBranchOptions,
  remoteBranchesOptions,
} from "@/lib/git/queries";
import { isSessionBranchName } from "@/lib/git/ref-name";
import type { CommittedNameSource } from "./useGenerateBranchName";

/** The comparison base for a branch's committed work: origin's copy of the
 *  default branch when the remote list has it, else the local default, else null.
 *  The rev is the full ref (a bare name resolves to a same-named tag first); the
 *  label is what the copy shows. */
export function committedNameBase(input: {
  defaultName: string | null;
  remoteBranches: readonly { remote: string; name: string }[];
  localNames: ReadonlySet<string>;
}): { rev: string; label: string } | null {
  const { defaultName, remoteBranches, localNames } = input;
  if (!defaultName) return null;
  // Prefer the remote-tracking ref: a stale local default skews the three-dot
  // diff, and when origin/HEAD resolved the default name the local twin may not
  // even exist.
  const onOrigin = remoteBranches.some(
    (b) => b.remote === "origin" && b.name === defaultName,
  );
  if (onOrigin)
    return {
      rev: `refs/remotes/origin/${defaultName}`,
      label: `origin/${defaultName}`,
    };
  return localNames.has(defaultName)
    ? { rev: `refs/heads/${defaultName}`, label: defaultName }
    : null;
}

/** Null without a base, a named rev, or any commit; subjects are the first 30 as given. */
export function committedNameSource(
  base: { rev: string; label: string } | null,
  namedRev: string | null,
  ahead: readonly { subject: string }[] | undefined,
): CommittedNameSource | null {
  const commits = ahead ?? [];
  if (!base || !namedRev || commits.length === 0) return null;
  // `ahead` is newest-first (plain `git log base..<ref>`); cap the subjects.
  return {
    base: base.label,
    baseRev: base.rev,
    compare: namedRev,
    subjects: commits.slice(0, 30).map((c) => c.subject),
  };
}

/** The same derivation over awaited reads. Never rejects. */
export async function resolveCommittedNameSource(
  queryClient: QueryClient,
  repoPath: string,
  namedRev: string | null,
  wait: InputWait,
): Promise<CommittedNameSource | null> {
  if (namedRev === null) return null;
  const remoteOptions = remoteBranchesOptions(repoPath);
  const [defaultName, remoteBranches, branches] = await Promise.all([
    awaitQueryInput(queryClient, defaultBranchOptions(repoPath), wait),
    awaitQueryInput(queryClient, remoteOptions, wait),
    awaitQueryInput(queryClient, branchesOptions(repoPath), wait),
  ]);
  if (!defaultName || remoteBranches === undefined) return null;
  // The render refuses an errored remote list as a base, and a failed refresh
  // keeps the older list cached under status "error".
  if (queryClient.getQueryState(remoteOptions.queryKey)?.status === "error")
    return null;
  const localNames = new Set(
    (branches ?? [])
      .filter((b) => !isSessionBranchName(b.name))
      .map((b) => b.name),
  );
  const base = committedNameBase({ defaultName, remoteBranches, localNames });
  if (!base || base.rev === namedRev) return null;
  const ahead = await awaitQueryInput(
    queryClient,
    branchAheadOptions(repoPath, base.rev, namedRev),
    wait,
  );
  return committedNameSource(base, namedRev, ahead);
}
