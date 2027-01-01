import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { awaitQueryInput, type InputWait } from "@/lib/ai/generate-inputs";
import { FULL_OID_RE } from "@/lib/git/oid";
import {
  branchAheadOptions,
  branchesOptions,
  defaultBranchOptions,
  remoteBranchesOptions,
  useBranchAhead,
  useRemoteBranches,
} from "@/lib/git/queries";
import { commitRev, isSessionBranchName } from "@/lib/git/ref-name";
import type { Branch } from "@/lib/git/types";
import type { CommittedNameSource } from "./useGenerateBranchName";

/** A commit to compare the committed work with in place of the default branch:
 *  `rev` is a FULL commit id, `label` is what the copy calls it. */
export interface CommittedNameBase {
  rev: string;
  label: string;
}

/** The given base in the form the reads take. Null for anything but a full id:
 *  a short one can read a same-named tag. */
function givenNameBase(base: CommittedNameBase): CommittedNameBase | null {
  return FULL_OID_RE.test(base.rev)
    ? { rev: commitRev(base.rev), label: base.label }
    : null;
}

/** The local branches a default branch can be among. */
function localNamesOf(branches: readonly Branch[] | undefined): Set<string> {
  return new Set(
    (branches ?? [])
      .filter((b) => !isSessionBranchName(b.name))
      .map((b) => b.name),
  );
}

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

/** The default branch as the base, over awaited reads. */
async function awaitDefaultBase(
  queryClient: QueryClient,
  repoPath: string,
  wait: InputWait,
): Promise<CommittedNameBase | null> {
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
  return committedNameBase({
    defaultName,
    remoteBranches,
    localNames: localNamesOf(branches),
  });
}

/** The same derivation over awaited reads, compared with `base` when the caller
 *  gives one: the default branch and the remote list are then never read. Never
 *  rejects. */
export async function resolveCommittedNameSource(
  queryClient: QueryClient,
  repoPath: string,
  namedRev: string | null,
  wait: InputWait,
  base?: CommittedNameBase,
): Promise<CommittedNameSource | null> {
  if (namedRev === null) return null;
  const compared =
    base === undefined
      ? await awaitDefaultBase(queryClient, repoPath, wait)
      : givenNameBase(base);
  if (!compared || compared.rev === namedRev) return null;
  const ahead = await awaitQueryInput(
    queryClient,
    branchAheadOptions(repoPath, compared.rev, namedRev),
    wait,
  );
  return committedNameSource(compared, namedRev, ahead);
}

/**
 * The rendered lookup behind the Generate button's `committedFallback` and
 * `committedStatus`: {@link resolveCommittedNameSource}'s comparison, read ahead
 * of a press. A host passes a null `namedRev` while it is closed or AI can't run:
 * that starts no remote listing and no log walk. Only `"ready"` makes a null
 * `source` mean there is no committed work.
 */
export function useCommittedNameSource(
  repoPath: string,
  namedRev: string | null,
  base?: CommittedNameBase,
): {
  source: CommittedNameSource | null;
  status: "ready" | "pending" | "error";
} {
  const byDefault = base === undefined;
  // Observed while `namedRev` is null too: the branch menu observes both anyway,
  // so opening a dialog re-reads neither.
  const defaultBranch = useQuery({
    ...defaultBranchOptions(repoPath),
    enabled: byDefault,
  });
  const branches = useQuery({
    ...branchesOptions(repoPath),
    enabled: byDefault,
  });
  const remoteBranches = useRemoteBranches(
    repoPath,
    byDefault && namedRev !== null,
  );
  const defaultName = defaultBranch.data ?? null;
  // Until the remote list settles, a missing `origin/<default>` means "not
  // loaded yet", not "absent" — falling back to the local default there is
  // exactly the stale ref this base resolution exists to avoid.
  const remoteBranchesSettled = !remoteBranches.isPending;
  // The default branch names the comparison base, so its own lookup gates the
  // fallback too: a null `defaultName` while it's still loading must not read as
  // "this repo has no default branch".
  const defaultBranchSettled = !defaultBranch.isPending;
  const givenRev = base?.rev;
  const givenLabel = base?.label;
  const compared = useMemo((): CommittedNameBase | null => {
    if (namedRev === null) return null;
    if (givenRev !== undefined && givenLabel !== undefined)
      return givenNameBase({ rev: givenRev, label: givenLabel });
    // An errored remote list can't be trusted as a base either: no base ⇒ no
    // fallback ⇒ the error state below renders instead of a silent local default.
    if (!defaultName || !remoteBranchesSettled || remoteBranches.isError)
      return null;
    return committedNameBase({
      defaultName,
      remoteBranches: remoteBranches.data ?? [],
      localNames: localNamesOf(branches.data),
    });
  }, [
    namedRev,
    givenRev,
    givenLabel,
    defaultName,
    remoteBranchesSettled,
    remoteBranches.isError,
    remoteBranches.data,
    branches.data,
  ]);
  // Commits the named ref has that the base doesn't. A null base leaves the
  // query disabled.
  const ahead = useBranchAhead(repoPath, compared?.rev ?? null, namedRev);
  // Mirrors `useBranchAhead`'s own enabled condition — a query that never
  // runs (base === compare: naming the local default with no `origin/<default>`)
  // must not read as "still loading" forever.
  const comparing =
    compared !== null && namedRev !== null && compared.rev !== namedRev;
  // Where origin has no default branch, only the local list can name the base, so
  // none found there counts only once that list answered.
  const localDecides =
    byDefault &&
    Boolean(defaultName) &&
    remoteBranchesSettled &&
    !remoteBranches.isError &&
    compared === null;
  // Never let the affordance claim there's no committed work on evidence it
  // doesn't have: while any input is in flight say so, and say so distinctly
  // when the lookup failed outright.
  const status =
    namedRev === null
      ? "ready"
      : (byDefault &&
            (!defaultBranchSettled ||
              (Boolean(defaultName) && !remoteBranchesSettled))) ||
          (localDecides && branches.isPending) ||
          (comparing && ahead.isPending)
        ? "pending"
        : (byDefault && (defaultBranch.isError || remoteBranches.isError)) ||
            (localDecides && branches.isError) ||
            (comparing && ahead.isError)
          ? "error"
          : "ready";
  const source = useMemo(
    () => committedNameSource(compared, namedRev, ahead.data),
    [compared, namedRev, ahead.data],
  );
  return { source, status };
}
