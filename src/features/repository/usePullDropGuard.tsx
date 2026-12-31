import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  isPullWouldDrop,
  isPullWouldReplay,
  isStalePullDecision,
  noSharedHistoryTitle,
  PULL_DECISION_STALE_MESSAGE,
  replayCommitsLabel,
  SHALLOW_HISTORY_HINT,
} from "@/lib/error-summary";
import type {
  PullDecision,
  PullDecisionShas,
  PullWouldDrop,
  PullWouldReplay,
} from "@/lib/git/api";
import {
  refuseWhileBranchPushes,
  repoKeys,
  usePullRebaseDecided,
} from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";
import { useConfirm } from "@/lib/stores/confirm";
import { originNoteFor } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { promotionBlocksCheckout } from "@/lib/stores/worktree-removal";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import { PROMOTION_BLOCKS_CHECKOUT } from "./checkout-copy";
import {
  PULL_DECISION_COPY,
  PullRebaseDropDialog,
} from "./PullRebaseDropDialog";
import type {
  StashReapplyRecovery,
  StashReapplyRequest,
} from "./useStashReapplyRecovery";

const OTHER_REPO_QUESTION =
  "Didn't pull — that question was for another repository. Switch back to it and try again.";

/**
 * The refuse → ask → re-run choreography for a rebase pull that would rewrite
 * local commits away. The guard fires before git touches the working tree, so
 * it is asked FIRST on a failed pull — ahead of the dirty-tree recovery, which
 * only ever sees refusals from the run itself.
 *
 * The decision is answered with the SHAs the refusal carried, never re-derived:
 * the app auto-fetches in the background, and Rust refuses outright if HEAD has
 * moved since the question was asked.
 *
 * `recovery` is the call site's own mounted recovery — the decided re-run can
 * still hit a dirty tree, and routing it through the existing hook keeps one
 * stash prompt on the surface instead of two.
 *
 * A rebase pull onto an upstream that shares no history, with no fork point,
 * asks through the shared confirm instead; Replay runs the decided rebase with
 * `keepBase = dropBase = newTip`. The backend recognises that pair and
 * recreates the branch's merges on the upstream unless `rebase.rebaseMerges`
 * provably reads off.
 * `waitClosed` is the Pull options menu's close: the confirm waits for it, so
 * the menu's focus return can't take the prompt's focus.
 */
export function usePullDropGuard(
  repoPath: string,
  recovery: StashReapplyRecovery,
  waitClosed?: () => Promise<void>,
) {
  const queryClient = useQueryClient();
  const decided = usePullRebaseDecided(repoPath);
  // The open question carries the repo it was raised in: the decided re-run
  // goes through a hook bound to the LIVE repo, so answering it after a repo
  // switch would rebase that repo with the old one's SHAs.
  const [asked, setAsked] = useState<{
    refusal: PullWouldDrop;
    repo: string;
  } | null>(null);
  const refusal = asked?.refusal ?? null;
  const [running, setRunning] = useState<PullDecision | null>(null);
  // `running` is set synchronously before the mutation is fired, while
  // `isPending` only turns true once react-query flushes its own notification —
  // one render frame apart. Taking either as busy closes that window, in which
  // the buttons would still be live and a close still honored.
  const busy = decided.isPending || running !== null;
  // Read only from async continuations, never in render.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Take `e` if it's one of the rebase-pull refusals; `false` means the caller
   *  still owns the error and should present it normally. A refusal settling
   *  after a repo switch is the caller's to report. */
  function handleError(e: unknown): boolean {
    if (isPullWouldReplay(e)) {
      if (useUiStore.getState().repoPath !== repoPath) return false;
      void askReplay(e, repoPath).catch(toastError);
      return true;
    }
    if (!isPullWouldDrop(e)) return false;
    if (useUiStore.getState().repoPath !== repoPath) return false;
    setAsked({ refusal: e, repo: repoPath });
    return true;
  }

  /** The same last look, for errors thrown by a stash → run → reapply retry.
   *  A retried rebase pull re-runs the fork-point guard (it fires before the
   *  stash), and a retried decision can outlive the tip it pinned — both would
   *  otherwise reach the user as a dead-end toast on exactly the scenario this
   *  feature exists to handle. */
  function handleRecoveryError(e: unknown): boolean {
    if (isStalePullDecision(e)) {
      toast(PULL_DECISION_STALE_MESSAGE);
      return true;
    }
    return handleError(e);
  }

  // Asked once the menu's close has settled. A repo switch, an unmount or a hide
  // during that wait (Settings and Explore unmount the repo view, Help hides it,
  // and the repo stays open) is reported the way the caller reports a refusal it
  // can no longer answer: no question was on screen yet, so nothing is asked.
  async function askReplay(refusal: PullWouldReplay, repo: string) {
    await waitClosed?.();
    const note = originNoteFor(repo);
    if (note) {
      toastErrorWithNote(refusal, note);
      return;
    }
    if (!mounted.current) {
      toastError(refusal);
      return;
    }
    const { branch, upstream, remoteUrl, count } = refusal;
    const source = remoteUrl === null ? upstream : `${upstream} (${remoteUrl})`;
    const replays =
      count === 1
        ? "Pulling with rebase replays your 1 local commit onto it."
        : `Pulling with rebase replays all ${count} local commits onto it.`;
    const body = `${source} has no commit in common with ${branch}. ${replays}`;
    const ok = await useConfirm.getState().ask({
      title: noSharedHistoryTitle(branch, upstream),
      body: refusal.shallow ? `${body} ${SHALLOW_HISTORY_HINT}` : body,
      confirmLabel: replayCommitsLabel(count),
      confirmVariant: "default",
    });
    if (!ok) return;
    if (useUiStore.getState().repoPath !== repo) {
      toast.info(OTHER_REPO_QUESTION);
      return;
    }
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    const currentName =
      queryClient
        .getQueryData<Branch[]>(repoKeys.branches(repoPath))
        ?.find((b) => b.isCurrent)?.name ?? null;
    if (refuseWhileBranchPushes(queryClient, repoPath, branch, currentName))
      return;
    setRunning("keep");
    try {
      await runDecided(
        {
          branch,
          decision: "keep",
          newTip: refusal.newTip,
          keepBase: refusal.newTip,
          dropBase: refusal.newTip,
          expectedTip: refusal.branchTip,
        },
        upstream,
        `replayed your commits onto ${upstream}`,
        `Replayed your commits onto ${upstream}`,
      );
    } finally {
      setRunning(null);
    }
  }

  // Awaited rather than given per-call callbacks, matching the recovery hook:
  // react-query drops those once the observer loses its listeners, and a rebase
  // the user explicitly authorized must report back either way. The caller
  // holds `running` around it, where the push re-check fires.
  async function runDecided(
    shas: PullDecisionShas,
    upstream: string,
    outcome: string,
    description: string,
  ) {
    const retry: StashReapplyRequest = {
      operationLabel: "pull",
      detail: upstream,
      reappliedMessage: `Pulled with rebase and reapplied your changes — ${outcome}.`,
      plainMessage: `Pulled with rebase — ${outcome}.`,
      run: { op: "pullRebaseDecided", ...shas },
      onUnhandledError: handleRecoveryError,
    };
    try {
      await decided.mutateAsync(shas);
      toast.success("Pulled with rebase", { description });
    } catch (e) {
      if (isStalePullDecision(e)) {
        toast(PULL_DECISION_STALE_MESSAGE);
      } else if (!mounted.current) {
        // The recovery's prompt needs this host, and its auto-stash retry would
        // run with nothing left to report it: an unmounted host only toasts,
        // as the plain pull does.
        toastError(e);
      } else if (!recovery.handleError(e, retry)) {
        toastError(e);
      }
    }
  }

  async function decide(decision: PullDecision) {
    if (!asked) return;
    const { refusal, repo } = asked;
    if (useUiStore.getState().repoPath !== repo) {
      toast.info(OTHER_REPO_QUESTION);
      setAsked(null);
      return;
    }
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      setAsked(null);
      return;
    }
    // The question stays up with the user's choice: only the push must finish;
    // the decided rebase would rewrite its branch under it.
    const currentName =
      queryClient
        .getQueryData<Branch[]>(repoKeys.branches(repoPath))
        ?.find((b) => b.isCurrent)?.name ?? null;
    if (
      refuseWhileBranchPushes(
        queryClient,
        repoPath,
        refusal.branch,
        currentName,
      )
    )
      return;
    // The answer travels with the retry: a dirty-tree recovery that reported
    // only "Pulled with rebase" would drop the very fact the user decided.
    const outcome = PULL_DECISION_COPY[decision].outcome(
      refusal.commits.length,
    );
    setRunning(decision);
    try {
      await runDecided(
        {
          branch: refusal.branch,
          decision,
          newTip: refusal.newTip,
          keepBase: refusal.newTip,
          dropBase: refusal.forkPoint,
          expectedTip: refusal.branchTip,
        },
        refusal.upstream,
        outcome,
        outcome,
      );
    } finally {
      // Closed on every settled outcome: the answer has been acted on, and a
      // modal left standing would cover the banner or stash prompt the failure
      // arms above just handed the user.
      setRunning(null);
      setAsked(null);
    }
  }

  return {
    handleError,
    handleRecoveryError,
    pending: busy,
    dialog: (
      <PullRebaseDropDialog
        refusal={refusal}
        busy={busy}
        running={running}
        onCancel={() => setAsked(null)}
        onDecide={(decision) => void decide(decision)}
      />
    ),
  };
}
