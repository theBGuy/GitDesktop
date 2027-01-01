import { useQueryClient } from "@tanstack/react-query";
import { upstreamBranchName } from "@/lib/git/push-tracking";
import {
  BRANCH_PUSH_ELSEWHERE_MESSAGE,
  type BranchPushState,
  branchPushHoldReason,
  headerDetectionFor,
  refuseWhileBranchPushes,
  useBranches,
  useHeaderDetection,
  usePendingBranchPushes,
  useRemotes,
  useRepoStatus,
} from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";
import { useAiConfigured, useAiEnabled } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { useCommittedNameSource } from "./committed-name-source";
import {
  type RemoteRenameOffer,
  RenameBranchDialog,
} from "./RenameBranchDialog";
import { rowPushTarget } from "./sync-controls-state";
import { rowUpstreamFacts } from "./use-push-branch";

/** The row's live upstream BRANCH, for the rename dialog's note: read off the
 *  merge ref (never the short upstream string), so a gone, local (`.`, which
 *  git reports as the remote name) or non-branch upstream gives no note. */
export function renameUpstreamOf(
  row: Branch | undefined,
): { remote: string; branch: string } | null {
  const branch = upstreamBranchName(row?.upstreamRemoteRef ?? null);
  return row &&
    !row.upstreamGone &&
    row.upstreamRemote &&
    row.upstreamRemote !== "." &&
    branch !== null
    ? { remote: row.upstreamRemote, branch }
    : null;
}

/** The remote step a rename of the row may offer: only for a live upstream of
 *  the SAME name on a listed remote; the backend re-derives every fact at the
 *  check. */
export function remoteRenameOfferOf(
  row: Branch | undefined,
  remotes: readonly string[] | undefined,
): RemoteRenameOffer {
  const upstream = renameUpstreamOf(row);
  if (
    !row ||
    upstream === null ||
    upstream.branch !== row.name ||
    !(remotes ?? []).includes(upstream.remote)
  )
    return null;
  const remote = upstream.remote;
  if (row.upstreamIsRemoteDefault) return { remote, blocked: "remoteDefault" };
  if (row.keepLocal) return { remote, blocked: "keepLocal" };
  // A push remote other than the upstream's would publish the new name
  // there; an unknown routing leaves the call to the backend's check.
  const pushTarget = rowPushTarget(rowUpstreamFacts(row));
  if (pushTarget.kind === "to" && pushTarget.remote !== remote)
    return {
      remote,
      blocked: "pushesElsewhere",
      pushRemote: pushTarget.remote,
    };
  return { remote, blocked: null };
}

/** Opening Rename is the one route a branch's own remote rename in this
 *  checkout leaves open (the dialog shows that run). What else holds it, by
 *  who runs it: "here" (this checkout's other push or check of the branch)
 *  outranks "elsewhere" (another worktree's push or rename of it). */
export function renameHoldKindOf(
  branch: string,
  live: {
    /** The repository's running pushes, another worktree's included. */
    pushes: readonly BranchPushState[];
    /** A check of this branch that ends in a push. */
    checking: boolean;
    /** The branch one of this checkout's pushes sends. */
    sentBy: (push: BranchPushState) => string | null;
  },
): "here" | "elsewhere" | null {
  if (
    live.checking ||
    live.pushes.some(
      (p) => !p.foreign && !p.renaming && live.sentBy(p) === branch,
    )
  )
    return "here";
  if (
    live.pushes.some((p) => p.foreign && (p.branch ?? p.startedOn) === branch)
  )
    return "elsewhere";
  return null;
}

/** The two halves of the hold every opener of {@link RenameBranchHost} carries:
 *  a rename moves the ref a running push is sending. */
export function useRenameBranchHold(repoPath: string): {
  /** Why Rename is held for `branch`, or null. */
  holdOf(branch: string): string | null;
  /** Fire time: true, with a toast, while a push other than the branch's own
   *  remote rename runs. */
  refuse(branch: string): boolean;
} {
  const queryClient = useQueryClient();
  const pushes = usePendingBranchPushes(repoPath, { foreign: true });
  const headerDetect = useHeaderDetection(repoPath);
  const currentName = useRepoStatus(repoPath).data?.branch.name ?? null;

  const kindOf = (branch: string) =>
    renameHoldKindOf(branch, {
      pushes,
      checking: headerDetect?.branch === branch,
      sentBy: (p) => p.branch ?? p.startedOn ?? currentName,
    });

  return {
    holdOf: (branch) => {
      switch (kindOf(branch)) {
        case "here":
          return branchPushHoldReason(
            pushes.some((p) => !p.foreign && p.paused),
          );
        case "elsewhere":
          return BRANCH_PUSH_ELSEWHERE_MESSAGE;
        default:
          return null;
      }
    },
    // `alsoHeld` carries only this checkout's own holds, so another worktree's
    // reads as elsewhere.
    refuse: (branch) =>
      refuseWhileBranchPushes(queryClient, repoPath, branch, currentName, {
        exceptOwnRename: true,
        alsoHeld:
          headerDetectionFor(repoPath)?.branch === branch ||
          kindOf(branch) === "here",
      }),
  };
}

/** The rename dialog for a surface with no branch menu behind it: derives the
 *  props the menu passes from the same functions. Stays mounted while closed
 *  (`branch` null), so the dialog can fade out; an opener asks
 *  {@link useRenameBranchHold} first, and drops `branch` when its repository
 *  changes. */
export function RenameBranchHost({
  repoPath,
  branch,
  note,
  onClose,
}: {
  repoPath: string;
  /** The branch to rename; null = closed. */
  branch: string | null;
  /** One more sentence in the dialog's description: directly after "Renames X.",
   *  before the upstream sentences. */
  note?: string;
  onClose: () => void;
}) {
  const status = useRepoStatus(repoPath).data;
  const branches = useBranches(repoPath).data;
  const remotes = useRemotes(repoPath).data;
  const aiEnabled = useAiEnabled();
  const aiConfigured = useAiConfigured();
  const openSettings = useUiStore((s) => s.openSettings);
  const row =
    branch === null ? undefined : branches?.find((b) => b.name === branch);
  // The full ref: a bare name resolves to a same-named tag first.
  const namedRev = branch === null ? null : `refs/heads/${branch}`;
  const committed = useCommittedNameSource(
    repoPath,
    aiEnabled && aiConfigured ? namedRev : null,
  );
  const entries = status?.entries ?? [];
  return (
    <RenameBranchDialog
      repoPath={repoPath}
      target={branch}
      targetUpstream={renameUpstreamOf(row)}
      remoteRename={remoteRenameOfferOf(row, remotes)}
      currentName={status?.branch.name ?? null}
      onClose={onClose}
      aiEnabled={aiEnabled}
      aiConfigured={aiConfigured}
      hasChanges={entries.length > 0}
      headExists={Boolean(status?.branch.oid)}
      entries={entries}
      committedFallback={committed.source}
      committedStatus={committed.status}
      committedRev={namedRev}
      note={note}
      onOpenSettings={openSettings}
    />
  );
}
