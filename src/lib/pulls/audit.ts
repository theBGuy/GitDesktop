import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  forgeFeatureReady,
  useForgeStatus,
  usePrList,
  usePrsForBranch,
} from "@/lib/git/queries";
import type { PrInfo, RemoteLens } from "@/lib/git/types";
import { applyRepoLens, useLensGate } from "@/lib/repo-lens/queries";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { usePrCreates } from "@/lib/stores/pr-create";
import { useUiStore } from "@/lib/stores/ui";
import type { LocalPrStatus } from "./local";
import { prRef } from "./pr-state";
import { useLocalPrs } from "./queries";

/** PR lifecycle states — the same vocabulary the branch picker badges use. */
export type PrAuditState = "open" | "draft" | "merged" | "closed";

/** Which pull request an audit speaks of. A remote number is valid only under
 *  the lens it was read through. */
export type AuditedPull =
  | {
      kind: "remote";
      number: number;
      lens: RemoteLens;
      /** null = not known: a parent row and a just-created one carry none. */
      headSha: string | null;
    }
  /** A local pull request has no head to compare: always null. */
  | { kind: "local"; id: string; headSha: null };

export interface PrAudit {
  state: PrAuditState;
  /** "#123" for a pull request, "!123" for a GitLab merge request, "local"
   *  for a local-only one. */
  label: string;
  pull?: AuditedPull;
}

/** Most actionable / authoritative state wins when a branch has several PRs.
 *  Both PR surfaces — the audit chips and BranchSwitcher's branch badges — rank
 *  from this one table. */
export const PR_RANK: Record<PrAuditState, number> = {
  open: 3,
  draft: 3,
  merged: 2,
  closed: 1,
};

/** GitHub's PR-state palette, via the app's semantic color tokens. */
export const PR_AUDIT_TONE: Record<PrAuditState, string> = {
  open: "text-success",
  draft: "text-muted-foreground",
  merged: "text-merged",
  closed: "text-destructive",
};

/** Short labels for a compact audit chip (text carries the meaning, not color). */
export const PR_AUDIT_LABEL: Record<PrAuditState, string> = {
  open: "PR open",
  draft: "PR draft",
  merged: "Merged",
  closed: "PR closed",
};

// Wire → audit-state vocabularies, shared with BranchSwitcher's branch badges so
// the two surfaces can't drift. LOCAL is total over LocalPrStatus so TS keeps
// it exhaustive; REMOTE indexes the forge's untyped wire string, so an unknown
// state falls back to "open" at the lookup site.
export const LOCAL_AUDIT_STATE: Record<LocalPrStatus, PrAuditState> = {
  open: "open",
  merged: "merged",
  closed: "closed",
};

export const REMOTE_AUDIT_STATE: Partial<Record<string, PrAuditState>> = {
  OPEN: "open",
  MERGED: "merged",
  CLOSED: "closed",
};

const remoteAuditState = (pr: PrInfo): PrAuditState =>
  pr.isDraft && pr.state === "OPEN"
    ? "draft"
    : (REMOTE_AUDIT_STATE[pr.state] ?? "open");

/**
 * Maps each branch name to its pull-request state, drawn from BOTH the local PR
 * store and (when `enabled` and a GitHub remote is connected) the repo's GitHub
 * PRs. This is the audit link for an agent session: its branch → was a PR opened,
 * and was it merged? Both sources matter because **promoting** a local PR to
 * GitHub closes the local record, so the merge then lives only on the remote PR;
 * looking at the local store alone would under-report a real merge as "closed".
 *
 * Why PR status and not `git merge-base --is-ancestor`: the squash/rebase merges
 * GitHub does by default leave no ancestor link, so an is-ancestor probe reports a
 * merged branch as un-merged. The PR's own status is the reliable signal.
 *
 * Remote lists are cached (30s) and shared with the rest of the app, and only
 * fetched when `enabled` — pass `false` until there's something finalized to audit.
 * A pull request this app just created counts from the forge's answer on, before
 * a list holds its row; one to the fork's parent only for `parentOf`.
 */
export function usePrAuditByBranch(
  repo: string,
  enabled: boolean,
  opts?: {
    /** Also look for an open pull request from this branch to the fork's parent.
     *  One branch only: a parent list's rows don't name the head's owner. */
    parentOf?: string | null;
  },
): Map<string, PrAudit> {
  const localPrs = useLocalPrs(repo);
  const forge = useForgeStatus(repo);
  const remote = enabled && forgeFeatureReady(forge.data, "pullRequests");
  // Origin lens: the branch audit maps the FORK's own branches to their PRs; the
  // fork/upstream lens is a PR/Issues-tab affordance.
  const openPrs = usePrList(repo, remote, "open", undefined, "origin");
  const closedPrs = usePrList(repo, remote, "closed", undefined, "origin");
  const lensGate = useLensGate(repo);
  const parentOf = opts?.parentOf || null;
  const parentWanted = remote && lensGate;
  const parentPrs = usePrsForBranch(repo, parentOf, parentWanted, "upstream");
  // The gate again: closing it keeps the last answer cached.
  const parentRows = parentWanted ? parentPrs.data : undefined;
  const creates = usePrCreates(repo);
  const provider = forge.data?.provider;

  return useMemo(() => {
    const map = new Map<string, PrAudit>();
    const consider = (branch: string, cand: PrAudit) => {
      const cur = map.get(branch);
      if (!cur || PR_RANK[cand.state] > PR_RANK[cur.state])
        map.set(branch, cand);
    };
    const considerRemote = (branch: string, pr: PrInfo, lens: RemoteLens) =>
      consider(branch, {
        state: remoteAuditState(pr),
        label: prRef(provider, pr.number),
        pull: {
          kind: "remote",
          number: pr.number,
          lens,
          headSha: pr.headSha || null,
        },
      });
    // Creates that no row of their own lens shows yet. Each goes ahead of its
    // lens's rows, the place its row takes in a newest-first list, so a tie
    // resolves the same way before and after the row lands.
    const considerCreated = (lens: RemoteLens, rows: PrInfo[]) => {
      for (const c of creates) {
        if (c.phase !== "created" || c.lens !== lens) continue;
        // For any other branch no list read here would hold its row later.
        if (lens === "upstream" && c.head !== parentOf) continue;
        if (rows.some((pr) => pr.number === c.number)) continue;
        consider(c.head, {
          state: c.draft ? "draft" : "open",
          label: prRef(provider, c.number),
          pull: { kind: "remote", number: c.number, lens, headSha: null },
        });
      }
    };
    const originRows = [...(openPrs.data ?? []), ...(closedPrs.data ?? [])];
    considerCreated("origin", originRows);
    // Remote PRs first, so they win ties against a local PR of equal state.
    for (const pr of originRows) {
      // Fork PRs never attach by name — same guard and rationale as
      // BranchSwitcher's prByBranch (origin-pinned lists).
      if (pr.crossRepository) continue;
      considerRemote(pr.headRefName, pr, "origin");
    }
    // Under a closed gate a parent number would open as the fork's own.
    if (lensGate) considerCreated("upstream", parentRows ?? []);
    // The read asked for this fork's branch by owner, so its rows are its own.
    if (parentOf !== null)
      for (const pr of parentRows ?? [])
        considerRemote(parentOf, pr, "upstream");
    for (const pr of localPrs.data ?? []) {
      consider(pr.head, {
        state: LOCAL_AUDIT_STATE[pr.status],
        label: "local",
        pull: { kind: "local", id: pr.id, headSha: null },
      });
    }
    return map;
  }, [
    openPrs.data,
    closedPrs.data,
    parentRows,
    parentOf,
    lensGate,
    creates,
    localPrs.data,
    provider,
  ]);
}

/** Opens the audited pull request in Pull requests under its own lens. Does
 *  nothing without `pull`. */
export function useOpenAuditedPr(repoPath: string): (audit: PrAudit) => void {
  const openPr = useUiStore((s) => s.openPr);
  const repoName = useUiStore((s) => s.repoName);
  const queryClient = useQueryClient();
  return ({ pull }) => {
    if (pull === undefined) return;
    // The store's navigator, never a bare select + tab switch: an audit names
    // merged and closed PRs too, and only this door arms the align that moves
    // the Pulls list to the tab the PR is on.
    openPr({
      kind: pull.kind,
      repoPath,
      repoName: repoName ?? repoNameFromPath(repoPath),
      ref: pull.kind === "remote" ? String(pull.number) : pull.id,
      section: null,
      // Inside the navigator's callback, so the lens (which clears a selection
      // made under the other one) and the selection land together. Never saved: a
      // press is a navigation, not a choice of what later sessions open on.
      beforeSelect:
        pull.kind === "remote"
          ? () =>
              applyRepoLens(queryClient, repoPath, pull.lens, {
                clearSelections: true,
                persist: false,
              })
          : undefined,
    });
  };
}
