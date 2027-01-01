import {
  InfoIcon,
  SparkleIcon,
  TrashIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useFocusOnControlsSwap } from "@/features/diff/use-hidden-trigger-focus";
import { PREFILTER_READ_REASON } from "@/lib/git/conflict-prefilter";
import {
  opAbortLossesReadNow,
  repoKeys,
  repoOpRunningNow,
  useDropStashBySha,
  useOpAbort,
  useOpContinue,
  useOpState,
  useRepoOpRunning,
  useStashCount,
} from "@/lib/git/queries";
import type { RepoOp } from "@/lib/git/types";
import { dispatchAction, useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { toastErrorFrom } from "@/lib/origin-toast";
import { useAiEnabled, useReviewConfigured } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useConflictResolve } from "@/lib/stores/conflict-resolve";
import { landedIn, refuseIfSwitched } from "@/lib/stores/notifications";
import { useStashReapplyMarker } from "@/lib/stores/stash-reapply-marker";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { AbortQuestion } from "./AbortQuestion";
import {
  activeRepoOp,
  bannerStatus,
  deriveStashBannerState,
  OP_VERBS,
  opInfoTone,
  opPhrase,
} from "./conflict-banner-state";
import { skipPickPrompt } from "./conflict-confirms";
import {
  STASH_DROP_GONE,
  STASH_DROP_MOVED,
  stashDropRestoreFailed,
} from "./stash-drop-copy";
import { toastLostStash } from "./useStashReapplyRecovery";

/** The finish control's label, per op. */
const OP_LABELS: Record<RepoOp, string> = {
  merge: "Finish merge",
  rebase: "Continue rebase",
  "cherry-pick": "Continue cherry-pick",
  revert: "Continue revert",
};

/** What Abort undoes, per op. A cherry-pick can be reached from "Cherry-pick to
 *  branch…", which switched branches to get here and whose abort does NOT switch
 *  back — so its copy promises this branch back, never the whole repository. */
const ABORT_DESCRIPTIONS: Record<RepoOp, string> = {
  merge:
    "Abandons the in-progress merge and restores the repository to the state before it started. Any conflict resolutions you've made will be lost.",
  rebase:
    "Abandons the in-progress rebase and restores the repository to the state before it started. Any conflict resolutions you've made will be lost.",
  "cherry-pick":
    "Abandons the in-progress cherry-pick and restores this branch to the state before the pick started. You stay on this branch, and any conflict resolutions you've made will be lost.",
  revert:
    "Abandons the in-progress revert and restores the repository to the state before it started. Any conflict resolutions you've made will be lost.",
};

/** The AI button drops to its icon below a 505px banner content box, where the
 *  full-label cluster (396.8px measured with "Continue cherry-pick") can't share
 *  a row with any status. Both classes carry the one cutoff. */
const AI_ICON_ONLY =
  "@max-[505px]/conflict-banner:pr-1.5 @max-[505px]/conflict-banner:*:data-[slot=ai-label]:hidden";

const BUSY_REASON = "An operation is in progress";

/** For a pick found empty where no question can follow the press. */
const NOTHING_STAGED_NOTICE =
  "The cherry-pick is paused with nothing staged. Stage the files that belong to it, or press Continue cherry-pick again to skip this commit.";

/** Clears the reapply marker only while it still names `stashSha`: a compound
 *  that ran meanwhile may have recorded a newer one. */
function clearMarkerIfStill(stashSha: string) {
  const { marker, clear } = useStashReapplyMarker.getState();
  if (marker?.stashSha === stashSha) clear();
}

/** Runs `then` once no dialog popup is mounted (capped at ~300 ms). The confirm
 *  host's dialog animates out and Base UI returns focus around its unmount, so a
 *  single frame can still see focus inside the closing popup. */
function afterDialogCloses(then: () => void): () => void {
  const start = performance.now();
  let frame = 0;
  const tick = () => {
    if (
      document.querySelector('[data-slot="dialog-content"]') &&
      performance.now() - start < 300
    ) {
      frame = requestAnimationFrame(tick);
      return;
    }
    then();
  };
  frame = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(frame);
}

const dialogClosed = () =>
  new Promise<void>((resolve) => {
    afterDialogCloses(resolve);
  });

function toastStashMoved() {
  toast.info(STASH_DROP_MOVED, {
    action: {
      label: "View stashes",
      onClick: (event) => {
        // Blur first so sonner's focus restore runs before the dialog opens,
        // not after (it would pull focus back out of it).
        event.currentTarget.blur();
        dispatchAction("view-stashes");
      },
    },
  });
}

function toastStashGone() {
  toast.info(STASH_DROP_GONE.banner);
}

/** The conflicted tail with its branch name in mono, wrapping anywhere: a long
 *  base name must never truncate the sentence. Branch names hold no spaces, so
 *  the detail is exactly what precedes the first " finished.". */
function ReapplyTail({ text, detail }: { text: string; detail?: string }) {
  const end = text.indexOf(" finished.");
  const start = detail ? end - detail.length : -1;
  if (!detail || start < 0 || text.slice(start, end) !== detail) return text;
  return (
    <>
      {text.slice(0, start)}
      <span className="font-mono [overflow-wrap:anywhere]">{detail}</span>
      {text.slice(end)}
    </>
  );
}

/** `repoPath`'s own claim, as the ref the swap hook reads. The hook clears its ref on
 *  either edge, but only a strip that goes uses the claim up: one that comes back is
 *  the user returning to a Continue still running. */
function useOwnClaim(
  claims: RefObject<Set<string>>,
  repoPath: string,
  stripUp: boolean,
): RefObject<boolean> {
  return {
    get current() {
      return claims.current.has(repoPath);
    },
    set current(held) {
      if (!held && !stripUp) claims.current.delete(repoPath);
    },
  };
}

/**
 * Guides an in-progress merge/rebase/cherry-pick/revert to its end: shows what's
 * mid-flight and how many conflicts remain, with Continue gated on every
 * conflict being resolved (staged) and Abort behind a confirm. Conflicts left by
 * reapplying an autostash are named as such, and once resolved the strip offers
 * to drop or keep the backup stash. Renders only its live region when the repo
 * is in a normal state.
 */
export function ConflictBanner({
  repoPath,
  conflictedPaths,
  statusUpdatedAt,
  landingRef,
}: {
  repoPath: string;
  conflictedPaths: string[];
  /** `dataUpdatedAt` of the status read `conflictedPaths` came from. */
  statusUpdatedAt: number;
  /** Where focus lands when an action here unmounts the strip under it. */
  landingRef: RefObject<HTMLElement | null>;
}) {
  const opState = useOpState(repoPath);
  const queryClient = useQueryClient();
  const abortOp = useOpAbort(repoPath);
  const continueOp = useOpContinue(repoPath);
  const running = useRepoOpRunning(repoPath);
  const aiEnabled = useAiEnabled();
  const reviewConfigured = useReviewConfigured();
  const startAll = useConflictResolve((s) => s.startAll);
  const retireWalk = useConflictResolve((s) => s.retire);
  const prefilterHold = useConflictResolve((s) => s.prefiltering === repoPath);
  // The repository whose Abort dialog is open: this banner outlives a switch, so
  // a settle in the one the user left must not close the dialog of the next.
  const [confirmAbortIn, setConfirmAbortIn] = useState<string | null>(null);
  const keepGoingRef = useRef<HTMLButtonElement>(null);
  const stashCount = useStashCount(repoPath);
  const marker = useStashReapplyMarker((s) => s.marker);
  const drop = useDropStashBySha(repoPath);
  const confirmClosed = useConfirm((s) => s.request === null);
  const tailId = useId();
  const dropBtnRef = useRef<HTMLButtonElement>(null);
  const continueBtnRef = useRef<HTMLButtonElement>(null);
  // The repositories whose Continue wants focus landed when their strip goes, which is
  // under the focused button: from the press until that, a failure or a question. A
  // re-read can take the strip away long after the command answered.
  const continueClaims = useRef(new Set<string>());
  // The repository whose cancelled drop confirm wants focus back on Drop. Read when
  // the dialog has finished closing, never when ask() resolves: that happens inside
  // the host's answer, while focus still sits on the dialog's own Cancel.
  const pendingCancelRefocus = useRef<string | null>(null);

  const conflictedCount = conflictedPaths.length;
  const op = activeRepoOp(opState.data);
  const { state, clearMarker } = deriveStashBannerState({
    marker,
    repoPath,
    opActive: op !== null,
    conflictedCount,
    statusUpdatedAt,
    stashCount: stashCount.data,
    stashCountUpdatedAt: stashCount.dataUpdatedAt,
  });
  const resolvedShown = op === null && state.kind === "resolved";
  const markerRows = op === null && state.kind !== "none";
  // When Drop, Keep or a refusal unmounts the reapply rows and focus fell to
  // <body>, land it on the panel's landing target. Change-only: never on mount.
  useFocusOnControlsSwap(markerRows, landingRef);
  useFocusOnControlsSwap(
    op !== null,
    landingRef,
    useOwnClaim(continueClaims, repoPath, op !== null),
  );
  // A strip that went while another repository was on screen gives the hook no edge.
  const opOver = opState.data !== undefined && op === null && running === null;
  useLayoutEffect(() => {
    if (!opOver) return;
    continueClaims.current.delete(repoPath);
    // Left set, it would open the question of the next operation without a press.
    if (confirmAbortIn === repoPath) setConfirmAbortIn(null);
  }, [opOver, repoPath, confirmAbortIn]);

  const clearSha = clearMarker ? marker?.stashSha : undefined;
  useEffect(() => {
    if (clearSha) clearMarkerIfStill(clearSha);
  }, [clearSha]);

  useEffect(() => {
    if (!confirmClosed) return;
    return afterDialogCloses(() => {
      const cancelledIn = pendingCancelRefocus.current;
      if (cancelledIn === null) return;
      pendingCancelRefocus.current = null;
      // A switch cancels the confirm too, and Drop is then the next repository's.
      if (!landedIn(cancelledIn).live) return;
      if (document.activeElement === document.body) {
        dropBtnRef.current?.focus();
      }
    });
  }, [confirmClosed]);

  useHotkeyAction(
    "drop-backup-stash",
    () => void doDrop(),
    resolvedShown && !drop.isPending,
  );
  useHotkeyAction(
    "keep-backup-stash",
    doKeep,
    resolvedShown && !drop.isPending,
  );

  const shown = op !== null || conflictedCount > 0 || resolvedShown;

  const canResolveWithAi = aiEnabled && reviewConfigured && conflictedCount > 0;
  const aiLabel =
    conflictedCount === 1 ? "Resolve with AI" : "Resolve all with AI";

  const busy = running !== null;
  const onError = (e: unknown) => toastErrorFrom(repoPath, e);
  const opVerb = op ? OP_VERBS[op] : null;
  // A rebase deliberately paused at an `edit` (not a conflict): the user amends
  // the commit via the Changes tab, then continues.
  const editPaused = Boolean(opState.data?.editPaused) && conflictedCount === 0;
  const bannerArgs = {
    op,
    conflictedCount,
    editPaused,
    rebaseStop: opState.data?.rebaseStop,
    stash: state,
  };
  const status = bannerStatus(bannerArgs);
  const infoTone = opInfoTone(bannerArgs);

  // Awaited rather than per-call callbacks: this banner unmounts the moment the
  // op ends (and rides an <Activity>-hidden tab), and react-query drops per-call
  // callbacks once the observer has no listeners. The op travels as an argument
  // because `op` is nullable at component scope.
  async function doContinue(target: RepoOp) {
    // Only at the press: the skip the user agreed to sends a second run below.
    if (repoOpRunningNow(queryClient, repoPath) !== null) return;
    // The pick the user agreed to skip, sent on the second turn.
    let skipPick: string | undefined;
    try {
      for (;;) {
        continueClaims.current.add(repoPath);
        const outcome = await continueOp.mutateAsync({ op: target, skipPick });
        const { away, live } = landedIn(repoPath);
        // Ended with no strip of this repository on screen: nothing is left to land for.
        if (!live || continueBtnRef.current === null) dropFocusClaim();
        if (outcome.kind === "completed") {
          toast.success(
            `${target === "merge" ? "Merge completed" : `${opVerb} continued`}${away}`,
          );
          break;
        }
        if (outcome.kind === "skipped") {
          // Either line speaks for the skipped pick alone: a longer sequence may
          // still have applied its remaining commits.
          toast.info(
            skipPick === undefined
              ? `Commit skipped${away} — your resolution left nothing to commit.`
              : `Commit skipped${away}. Your uncommitted changes are untouched.`,
          );
          break;
        }
        dropFocusClaim();
        if (
          refuseIfSwitched(
            repoPath,
            "it's still paused",
            "before the cherry-pick finished",
          )
        )
          return;
        // Only a press may bring the question, so it never opens under a click meant
        // for something else: not after hooks ran, not over a dialog opened while the
        // answer was out, nor for a pick that changed between the question and its yes.
        if (
          outcome.kind === "nothingStaged" ||
          skipPick !== undefined ||
          useConfirm.getState().request !== null ||
          anyOpenModal()
        ) {
          toast.warning(NOTHING_STAGED_NOTICE);
          return;
        }
        // The dialog returns focus to what held it: WebKit gives a clicked button
        // none, so the button takes it here.
        if (document.activeElement === document.body)
          continueBtnRef.current?.focus();
        if (!(await useConfirm.getState().ask(skipPickPrompt(outcome.paths))))
          return;
        if (refuseIfSwitched(repoPath, "nothing was skipped")) return;
        skipPick = outcome.pick;
      }
      // The strip can unmount while the prompt still fades out, before Base UI
      // returns focus to a button that is gone.
      if (skipPick !== undefined) rescueOrphanedFocus();
    } catch (e) {
      dropFocusClaim();
      onError(e);
    }
  }

  function dropFocusClaim() {
    continueClaims.current.delete(repoPath);
  }

  function askToAbort(target: RepoOp) {
    // A dialog still on its way out holds the last answer.
    queryClient.removeQueries({
      queryKey: repoKeys.opAbortLosses(repoPath, target),
    });
    setConfirmAbortIn(repoPath);
  }

  async function doAbort(target: RepoOp, shown: string[] | null) {
    if (repoOpRunningNow(queryClient, repoPath) !== null) return;
    if (!opAbortLossesReadNow(queryClient, repoPath, target)) return;
    const closeOwn = () =>
      setConfirmAbortIn((openIn) => (openIn === repoPath ? null : openIn));
    // A walk or prefilter on this tree must not land on the files the abort
    // puts back.
    retireWalk(repoPath);
    try {
      const unseen = await abortOp.mutateAsync({ op: target, shown });
      if (unseen) {
        // Nothing was aborted: ask again over what would go now, unless the user is at
        // the question of another repository.
        const queryKey = repoKeys.opAbortLosses(repoPath, target);
        // A read from before the press would put its older names back.
        await queryClient.cancelQueries({ queryKey });
        queryClient.setQueryData(queryKey, unseen);
        setConfirmAbortIn((openIn) => openIn ?? repoPath);
        return;
      }
      closeOwn();
      toast.success(`Aborted the ${target}${landedIn(repoPath).away}`);
    } catch (e) {
      closeOwn();
      onError(e);
    }
  }

  /** A fast drop settles before the confirm's exit, so its strip can unmount
   *  while focus is still in the dialog; Base UI then returns focus to a removed
   *  Drop button and it falls to `<body>`. The refs follow the repository on screen,
   *  so a run whose repository the user left by then moves nothing. */
  function rescueOrphanedFocus() {
    afterDialogCloses(() => {
      if (!landedIn(repoPath).live) return;
      if (document.activeElement !== document.body) return;
      (dropBtnRef.current ?? landingRef.current)?.focus();
    });
  }

  async function doDrop() {
    // A superseding ask resolves ours false without the request passing through
    // null, so a flag left from that cancel must not fire on a later close.
    pendingCancelRefocus.current = null;
    const recorded = useStashReapplyMarker.getState().marker;
    if (!recorded || recorded.repoPath !== repoPath) return;
    const ok = await useConfirm.getState().ask({
      title: "Drop the backup stash?",
      body: (
        <>
          Permanently deletes the backup stash (
          <span className="font-mono">{recorded.stashSha.slice(0, 7)}</span>)
          saved before the {opPhrase(recorded)}, along with the changes it
          holds. Your working tree stays as it is now. This cannot be undone.
        </>
      ),
      confirmLabel: "Drop stash",
      confirmVariant: "destructive",
    });
    if (!ok) {
      pendingCancelRefocus.current = repoPath;
      return;
    }
    // The prompt was up for a while: the marker may have moved on. A repo
    // switch already cancelled the prompt with its own notice.
    if (useUiStore.getState().repoPath !== repoPath) return;
    const live = useStashReapplyMarker.getState().marker;
    if (live?.repoPath !== repoPath || live.stashSha !== recorded.stashSha) {
      // A cleared marker needn't mean the backup is gone (a newer stash or a
      // settling compound retires it too), so both causes read as a change.
      toastStashMoved();
      await dialogClosed();
      if (!landedIn(repoPath).live) return;
      // The strip that hosted Drop is gone or replaced, so wherever Base UI's
      // fallback put focus, it was never the user's choice: place it outright.
      (dropBtnRef.current ?? landingRef.current)?.focus();
      return;
    }
    let outcome: Awaited<ReturnType<typeof drop.mutateAsync>>;
    try {
      outcome = await drop.mutateAsync(recorded.stashSha);
    } catch (e) {
      // The offer stands for a retry.
      toastError(e);
      rescueOrphanedFocus();
      return;
    }
    switch (outcome.kind) {
      case "dropped":
        toast.success("Backup stash dropped");
        break;
      case "moved":
        toastStashMoved();
        break;
      case "gone":
        toastStashGone();
        break;
      case "restoreFailed":
        toastLostStash(stashDropRestoreFailed(outcome.droppedSha), repoPath);
        break;
      default:
        // No return: an unknown kind still runs the retire-and-rescue tail.
        outcome satisfies never;
    }
    // Every verdict retires this offer: a refusal would only refuse again. The
    // clear waits out the confirm's exit so Base UI returns focus to a mounted
    // Drop button (an earlier unmount sends it to an older element instead);
    // the strip then unmounts onto <body>, which the marker-rows rescue catches.
    await dialogClosed();
    clearMarkerIfStill(recorded.stashSha);
    rescueOrphanedFocus();
  }

  function doKeep() {
    const recorded = useStashReapplyMarker.getState().marker;
    if (recorded?.repoPath === repoPath) clearMarkerIfStill(recorded.stashSha);
  }

  return (
    <>
      {/* Pre-mounted in every state, at one tree position: a live region created
          together with its text announces unreliably. No aria-busy, which would
          withhold the announcement. */}
      <div role="status" className="sr-only">
        {state.kind === "resolved" ? state.announcement : ""}
      </div>
      {shown && (
        // One row while the full status and the actions fit side by side;
        // otherwise the actions wrap under it, right-aligned. The status keeps
        // its content basis so line-breaking measures its whole text and it
        // never truncates.
        <div className="@container/conflict-banner flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-3 py-1.5 text-xs">
          <span
            className={cn(
              "flex min-w-0 grow items-start gap-1.5",
              infoTone ? "text-info" : "text-warning",
            )}
          >
            {infoTone ? (
              <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
            ) : (
              <WarningIcon className="mt-0.5 size-3.5 shrink-0" />
            )}
            <span className="min-w-0 text-pretty">
              {status.kind === "text" ? (
                status.text
              ) : (
                <>
                  {status.lead}
                  <span id={tailId} className="block text-muted-foreground">
                    <ReapplyTail text={status.tail} detail={marker?.detail} />
                  </span>
                </>
              )}
            </span>
          </span>
          {/* `empty:hidden` drops the item when there is nothing to act on: an
              empty flex item still takes the column gap and would wrap onto a
              blank line. */}
          <div className="ml-auto flex shrink-0 items-center gap-1.5 empty:hidden">
            {canResolveWithAi && (
              <DisabledReasonButton
                size="xs"
                variant="ghost"
                className={AI_ICON_ONLY}
                // The reason owns the hover text while held.
                title={prefilterHold ? undefined : aiLabel}
                aria-label={aiLabel}
                disabled={prefilterHold}
                reason={PREFILTER_READ_REASON}
                onClick={() => startAll(conflictedPaths, repoPath)}
              >
                {prefilterHold ? (
                  <Spinner aria-hidden data-icon="inline-start" />
                ) : (
                  <SparkleIcon data-icon="inline-start" />
                )}
                <span data-slot="ai-label">{aiLabel}</span>
              </DisabledReasonButton>
            )}
            {resolvedShown && (
              <>
                <DisabledReasonButton
                  ref={dropBtnRef}
                  variant="ghost"
                  size="xs"
                  className="text-destructive"
                  disabled={drop.isPending}
                  reason={BUSY_REASON}
                  aria-describedby={tailId}
                  onClick={() => void doDrop()}
                >
                  {drop.isPending ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <TrashIcon data-icon="inline-start" />
                  )}
                  Drop backup stash…
                </DisabledReasonButton>
                <DisabledReasonButton
                  variant="outline"
                  size="xs"
                  disabled={drop.isPending}
                  reason={BUSY_REASON}
                  aria-describedby={tailId}
                  onClick={doKeep}
                >
                  Keep it
                </DisabledReasonButton>
              </>
            )}
            {op && (
              <>
                <DisabledReasonButton
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  reason={BUSY_REASON}
                  onClick={() => askToAbort(op)}
                >
                  Abort
                </DisabledReasonButton>
                <DisabledReasonButton
                  ref={continueBtnRef}
                  size="xs"
                  disabled={busy || conflictedCount > 0}
                  // Always a reason: without one the button is natively disabled
                  // while it runs, and drops the focus its press left on it.
                  reason={
                    conflictedCount > 0
                      ? "Resolve every conflict first"
                      : BUSY_REASON
                  }
                  onClick={() => void doContinue(op)}
                >
                  {running === "continue" && (
                    <Spinner data-icon="inline-start" />
                  )}
                  {OP_LABELS[op]}
                </DisabledReasonButton>

                <Dialog
                  open={confirmAbortIn === repoPath}
                  onOpenChange={(open) =>
                    setConfirmAbortIn(open ? repoPath : null)
                  }
                >
                  <DialogContent initialFocus={keepGoingRef}>
                    <AbortQuestion
                      repoPath={repoPath}
                      op={op}
                      isOpen={confirmAbortIn === repoPath}
                      running={running}
                      busyReason={BUSY_REASON}
                      keepGoingRef={keepGoingRef}
                      onKeepGoing={() => setConfirmAbortIn(null)}
                      onAbort={(shown) => void doAbort(op, shown)}
                    >
                      <DialogHeader>
                        <DialogTitle className="pr-8">
                          {editPaused
                            ? "Abort editing history?"
                            : `Abort the ${op}?`}
                        </DialogTitle>
                        <DialogDescription>
                          {editPaused
                            ? "Abandons the rebase and restores your branch to its original history. Any changes you've amended into this commit are lost."
                            : ABORT_DESCRIPTIONS[op]}
                        </DialogDescription>
                      </DialogHeader>
                    </AbortQuestion>
                  </DialogContent>
                </Dialog>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
