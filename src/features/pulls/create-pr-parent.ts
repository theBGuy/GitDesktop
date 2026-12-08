import { queryOptions } from "@tanstack/react-query";
import { presentError } from "@/lib/error-summary";
import * as api from "@/lib/git/api";
import type { RemoteLens } from "@/lib/git/types";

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

/** A preset's base while the dialog is on the preset's target and that target
 *  is the effective one. It holds until the gate's reads settle, so a gate
 *  settled off drops it and the fork reconcile reseeds. */
export function presetBaseFor(
  preset: { target: RemoteLens; base: string; baseRef?: string } | undefined,
  target: RemoteLens,
  lens: RemoteLens,
  gateAnswered: boolean,
): { name: string; ref: string } | null {
  return preset?.baseRef !== undefined &&
    target === preset.target &&
    (lens === preset.target || !gateAnswered)
    ? { name: preset.base, ref: preset.baseRef }
    : null;
}

/** The base's identity ref, spelled in full since a bare name resolves to a
 *  same-named tag first: a selected preset's own ref, else the parent's
 *  remote-tracking branch or the local one. Null while undecided: no base, or
 *  the parent's read still pending, when `base` is still the fork's seed. */
export function createPrBaseRef(input: {
  lens: RemoteLens;
  base: string;
  parentPending: boolean;
  activeRef: string | null;
}): string | null {
  const { lens, base, parentPending, activeRef } = input;
  if (!base || (lens === "upstream" && parentPending)) return null;
  if (activeRef !== null) return activeRef;
  return lens === "upstream"
    ? `refs/remotes/upstream/${base}`
    : `refs/heads/${base}`;
}

/** Whether a base identity ref is the head branch itself. Full refs on both
 *  sides: a head equal to the parent's base name is still a distinct ref
 *  (local branch vs. upstream's), so only identical refs are "same". */
export function isSameBranchRef(baseRef: string | null, head: string): boolean {
  return baseRef !== null && head !== "" && baseRef === `refs/heads/${head}`;
}

/** What a Create dialog's generated draft describes. */
export interface CreatePrIdentity {
  lens: RemoteLens;
  baseRef: string | null;
  head: string;
  /** The form draft a result writes into. */
  draft: number;
}

export interface CreatePrIdentityInput {
  /** The effective lens: the target under the gate. */
  lens: RemoteLens;
  base: string;
  head: string;
  draft: number;
  /** The parent's branch read; a failed read answers with no names. */
  parent: { pending: boolean; names: readonly string[]; base: string };
  /** The fork side's branches, and the base it gives an unfitting one. */
  forkNames: readonly string[];
  forkBase: () => string;
  presetBase: { name: string; ref: string } | null;
}

/** A Create dialog's content identity with its base reconcile applied. The
 *  dialog's reconcile writes `reseed`, and a generation run and each of its
 *  deliveries compare identities, so the base a result describes and the base
 *  the dialog settles on come from one rule and can't drift. */
export function createPrIdentity(input: CreatePrIdentityInput): {
  identity: CreatePrIdentity;
  /** The base once the reconcile settled. */
  base: string;
  /** The reconcile's write; null while the base stands. */
  reseed: string | null;
} {
  const { lens, base, parent, presetBase } = input;
  const activeRefOf = (b: string) =>
    presetBase !== null && b === presetBase.name ? presetBase.ref : null;
  let reseed: string | null = null;
  if (lens === "upstream") {
    // Without the parent's refs the seed stands rather than clearing mid-read.
    if (!parent.pending)
      reseed = parentTargetBase({
        base,
        parentNames: parent.names,
        parentBase: parent.base,
        presetActive: activeRefOf(base) !== null,
      });
  } else if (
    base &&
    !input.forkNames.includes(base) &&
    activeRefOf(base) === null
  ) {
    reseed = input.forkBase();
  }
  const settled = reseed ?? base;
  return {
    identity: {
      lens,
      baseRef: createPrBaseRef({
        lens,
        base: settled,
        parentPending: parent.pending,
        activeRef: activeRefOf(settled),
      }),
      head: input.head,
      draft: input.draft,
    },
    base: settled,
    reseed,
  };
}

/** Whether two identities describe the same content; an undecided base
 *  matches nothing. */
export function sameCreatePrIdentity(
  a: CreatePrIdentity,
  b: CreatePrIdentity,
): boolean {
  return (
    a.baseRef !== null &&
    a.baseRef === b.baseRef &&
    a.lens === b.lens &&
    a.head === b.head &&
    a.draft === b.draft
  );
}
