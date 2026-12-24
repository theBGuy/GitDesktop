import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { isForcePushBlocked } from "@/lib/branch-rules/match";
import {
  useEffectiveBranchRules,
  useEffectiveBranchRulesSettling,
} from "@/lib/branch-rules/queries";
import { gitCommitDetails, headBranchPin } from "@/lib/git/api";
import {
  commitRunningNow,
  repoStatusOptions,
  repoStatusPoll,
} from "@/lib/git/queries";
import type { RepoStatus } from "@/lib/git/types";
import { useSettings } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useRepoVisitReset } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { useRetained } from "@/lib/use-retained";
import {
  replacesMessageConfirm,
  replacesTypedMessage,
} from "./commit-confirms";
import { useHeadPublishedElsewhere } from "./use-head-published";

/** Which published state an amend confirm describes: the upstream (amending
 *  force-pushes), a remote branch other than an upstream, or an unread check. */
export type AmendConfirmVariant = "upstream" | "elsewhere" | "unchecked";

/** Whether a commit in `repoPath` refuses an amend or undo, said in a toast: a running
 *  one is about to move HEAD, and a failed one's message, back or still waiting for a
 *  generation to end, would meet the message they put in the box. */
export function refuseWhileCommitRuns(
  queryClient: QueryClient,
  repoPath: string,
): boolean {
  if (commitRunningNow(queryClient, repoPath)) {
    toast.error("A commit is still running — try again when it finishes.");
    return true;
  }
  const waiting = Object.values(useUiStore.getState().pendingCommits).some(
    (p) => p.repoPath === repoPath,
  );
  if (waiting) {
    toast.error(
      "A failed commit's message is waiting for Generate to finish. Try again after that.",
    );
  }
  return waiting;
}

/**
 * Loads a commit's message into the commit box and switches to the Changes
 * tab in amend mode. Shared by the history context menu and the commit
 * detail actions menu. Throws on lookup failure; callers surface the error.
 * Resolves whether the amend landed: false when the user moved on (another
 * navigation or repo) while the commit loaded, which is silent, or declined to
 * replace a typed message in the commit box, or when a commit refuses it
 * ({@link refuseWhileCommitRuns}).
 */
export function useAmendCommit(repoPath: string) {
  const queryClient = useQueryClient();
  const noteUserInteraction = useUiStore((s) => s.noteUserInteraction);
  const landAmend = useUiStore((s) => s.landAmend);

  return useCallback(
    async (hash: string): Promise<boolean> => {
      // The request is a navigation (to Changes), so it bumps NOW, and the bump
      // stands even if the lookup fails: the click is the user's latest request.
      // The landing after the await is non-bumping and only while nothing moved.
      noteUserInteraction();
      const { interactionEpoch: epoch, repoPath: firedOn } =
        useUiStore.getState();
      // The branch pin is the HEAD shown when this runs (on the force-push route, at
      // confirm), stored beside the oid pin; an unread status leaves the oid pin to
      // stand alone.
      const shownHead = queryClient.getQueryData<RepoStatus>(
        repoStatusOptions(repoPath).queryKey,
      )?.branch;
      const branch = shownHead ? headBranchPin(shownHead) : null;
      const details = await gitCommitDetails(repoPath, hash);
      const moved = () => {
        const live = useUiStore.getState();
        return live.interactionEpoch !== epoch || live.repoPath !== firedOn;
      };
      if (moved()) return false;
      // Asked last, right before the box is written; a Cancel answers false, so
      // the force-push dialog's "Don't show again" never saves.
      const draft = useUiStore.getState();
      if (
        replacesTypedMessage(
          { title: draft.commitTitle, body: draft.commitBody },
          details,
        )
      ) {
        const ask = useConfirm.getState().ask;
        if (!(await ask(replacesMessageConfirm("amend", hash)))) return false;
        if (moved()) return false;
      }
      // Below both awaits: a commit can start during either.
      if (refuseWhileCommitRuns(queryClient, repoPath)) return false;
      landAmend(hash, branch, details.subject, details.body);
      return true;
    },
    [repoPath, queryClient, noteUserInteraction, landAmend],
  );
}

const RULES_SETTLING_MESSAGE =
  "Branch rules are still loading — try again in a moment";

const STATUS_SETTLING_MESSAGE =
  "Still reading this branch's state — try again in a moment";

const protectedBranchMessage = (name: string) =>
  `${name} is protected: force-pushing (amending a pushed commit) is blocked by a branch rule`;

/** The only status fields the force-push gate reads. Structural sharing keeps an
 *  equal result referentially stable, so working-tree changes in the polled
 *  status don't re-render the hosts (the commit detail view's diff pane). */
const selectAmendBranch = (s: RepoStatus) => ({
  name: s.branch?.name ?? null,
  upstream: s.branch?.upstream ?? null,
  upstreamGone: s.branch?.upstreamGone ?? false,
  ahead: s.branch?.ahead ?? 0,
});

/**
 * Whether rewriting HEAD means force-pushing it (an upstream exists, isn't gone,
 * and HEAD isn't ahead of it), and why such a rewrite can't run right now.
 * Amend and Edit dates share it for the force-push arm; a branch with no
 * upstream is outside it (both read `useHeadPublishedElsewhere` for that).
 */
export function useForcePushGate(repoPath: string) {
  const branch = useQuery({
    ...repoStatusOptions(repoPath),
    ...repoStatusPoll,
    select: selectAmendBranch,
  }).data;
  const rulesConfig = useEffectiveBranchRules(repoPath);
  // While either rules scope is on its FIRST read the effective config stands in
  // as empty, so `isForcePushBlocked` is vacuously false — the force-push arm
  // holds on this instead. A plain amend never consults the rules, so it never
  // holds on them.
  const rulesSettling = useEffectiveBranchRulesSettling(repoPath);

  const upstream = branch?.upstream ?? null;
  // A gone upstream (remote branch deleted) reads as no upstream: the commit
  // isn't on any live remote, so amending it is a plain re-commit, not a
  // force-push.
  const needsForcePush =
    upstream !== null && !branch?.upstreamGone && (branch?.ahead ?? 0) === 0;
  // The same stand-in problem one axis out: with no status data there is no
  // branch, so `needsForcePush` reads vacuously false and the whole force-push
  // arm is skipped. An ERRORED read is the same blind state and holds too — the
  // query's 5s interval keeps asking, so the hold lifts itself as soon as any
  // read lands, and from then on the gate reads measured values.
  const statusSettling = branch === undefined;
  const protectedBranch =
    needsForcePush &&
    !rulesSettling &&
    !!branch?.name &&
    isForcePushBlocked(rulesConfig, branch.name);

  /** Why a HEAD rewrite must not run now, or null. */
  function refusal(): string | null {
    // Ahead of the `needsForcePush` test, which is the value this hold protects.
    if (statusSettling) return STATUS_SETTLING_MESSAGE;
    if (!needsForcePush) return null;
    if (rulesSettling) return RULES_SETTLING_MESSAGE;
    if (protectedBranch && branch?.name)
      return protectedBranchMessage(branch.name);
    return null;
  }

  return {
    upstream,
    branchName: branch?.name ?? null,
    needsForcePush,
    /** A branch rule blocks force-pushing this pushed HEAD. */
    protectedBranch,
    refusal,
  };
}

/**
 * Amend, gated by a confirmation when the commit is already published: on the
 * upstream (an upstream exists and HEAD isn't ahead of it, so it force-pushes),
 * or, with no live upstream, on a remote branch or unchecked. Returns the
 * request function plus the state to drive an `<AmendForcePushDialog>`. Pair it
 * with that dialog at the call site.
 */
export function useAmendWithConfirm(repoPath: string) {
  const queryClient = useQueryClient();
  const gate = useForcePushGate(repoPath);
  const publishedElsewhere = useHeadPublishedElsewhere(repoPath);
  const settings = useSettings();
  const amend = useAmendCommit(repoPath);
  // The variant latches with the hash: a count refetch under the open dialog
  // must not change what it says.
  const [pending, setPending] = useState<{
    hash: string;
    variant: AmendConfirmVariant;
  } | null>(null);
  // A pending amend belongs to the visit it was asked in: a confirm left open
  // across a switch would amend the old repo's commit. Reset in render: an
  // effect would paint the dialog open over the new visit first.
  useRepoVisitReset(repoPath, () => setPending(null));
  // Held through the close fade, so the closing dialog keeps its copy.
  const shownVariant = useRetained<AmendConfirmVariant>(
    pending?.variant ?? "upstream",
    pending !== null,
  );

  const { upstream, needsForcePush } = gate;
  // A count still loading or disagreeing with HEAD amends without asking, as
  // Edit dates shows no line then.
  const variant = ((): AmendConfirmVariant | null => {
    if (needsForcePush) return "upstream";
    if (publishedElsewhere === "already-pushed") return "elsewhere";
    if (publishedElsewhere === "unpushed-unchecked") return "unchecked";
    return null;
  })();

  // Amending an already-pushed commit means force-pushing it. Shared by request
  // and confirm so the two refusal paths can't drift.
  function forcePushRefused(): boolean {
    const reason = gate.refusal();
    if (reason === null) return false;
    toast.error(reason);
    return true;
  }

  function requestAmend(hash: string) {
    if (refuseWhileCommitRuns(queryClient, repoPath)) return;
    if (forcePushRefused()) return;
    if (variant !== null && (settings.data?.confirmAmendForcePush ?? true)) {
      setPending({ hash, variant });
    } else {
      amend(hash).catch(toastError);
    }
  }

  /** True once the amend has actually STARTED — the gate accepted it AND the
   *  commit loaded into the box. The dialog keys its "Don't show again" write on
   *  this, so neither a refusal, a failed lookup (a commit gc'd or rewritten
   *  under the open dialog), nor a landing the user navigated away from turns
   *  off the prompt. */
  async function confirmAmend(): Promise<boolean> {
    const hash = pending?.hash ?? null;
    setPending(null);
    if (refuseWhileCommitRuns(queryClient, repoPath)) return false;
    // The gate can flip under an open dialog: the rules may have settled to
    // blocked, or may still be settling. Every read it takes is pre-await.
    if (forcePushRefused()) return false;
    if (!hash) return false;
    try {
      return await amend(hash);
    } catch (e) {
      toastError(e);
      return false;
    }
  }

  return {
    requestAmend,
    /** Props for the paired <AmendForcePushDialog>. */
    forcePushDialog: {
      open: pending !== null,
      variant: shownVariant,
      upstream,
      onConfirm: confirmAmend,
      onCancel: () => setPending(null),
    },
  };
}
