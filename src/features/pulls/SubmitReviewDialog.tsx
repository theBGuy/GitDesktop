import {
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { DIALOG_SCROLL_X_HIDDEN } from "@/components/dialog-scroll";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LoadFailed } from "@/components/load-failed";
import { hostedImagesFor } from "@/components/markdown/markdown-images";
import { MarkdownEditor } from "@/components/markdown-editor";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import {
  SUMMARY_DISCARD_BODY,
  useDiscardGuard,
} from "@/components/use-discard-guard";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { presentError, reviewMayHavePosted } from "@/lib/error-summary";
import type { ReviewVerdict } from "@/lib/git/api";
import { useForgeGhHost } from "@/lib/git/host";
import {
  isPendingFor,
  pendingWriteMatching,
  usePendingPrWrites,
  usePendingRepoWrites,
  useSubmitReview,
} from "@/lib/git/queries";
import type { DraftCommentIn, RemoteLens } from "@/lib/git/types";
import {
  ACT_PENDING_REASON,
  pendingWriteReason,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import type { PrNoun } from "@/lib/pulls/pr-state";
import {
  type ClearReviewDraftsVars,
  knownStoreKey,
  LOCAL_REVIEW_WRITES_FAMILY,
  type ShownReviewDraft,
  storedDrafts,
  useClearReviewDrafts,
  useReviewDrafts,
  useWritingReviewDraft,
} from "@/lib/pulls/review-drafts";
import { type ConfirmRequest, useConfirm } from "@/lib/stores/confirm";
import { toastError } from "@/lib/toast";
import { isUnread } from "@/lib/unread-store";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";

/**
 * One verdict option. An unavailable verdict stays VISIBLE and disabled, its reason
 * taking the hint's place — the radio twin of `DisabledReasonButton` (wrapper title +
 * `aria-describedby`), except the reason renders visibly: a natively-disabled radio
 * can't take focus, so a hover-only tooltip would reach neither keyboard nor AT users.
 */
function VerdictOption({
  value,
  label,
  hint,
  reason,
}: {
  value: ReviewVerdict;
  label: string;
  /** What choosing this verdict does — shown when it's available. */
  hint: string;
  /** Why it isn't available; absent when it is. */
  reason?: string;
}) {
  const hintId = useId();
  return (
    <label
      className={cn(
        "flex items-center gap-2",
        reason ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer",
      )}
      title={reason}
    >
      <Radio
        value={value}
        disabled={Boolean(reason)}
        aria-describedby={hintId}
      />
      {label}
      <span id={hintId} className="text-muted-foreground">
        — {reason ?? hint}
      </span>
    </label>
  );
}

/** The discard prompt's body while pending comments exist: a discard drops only
 *  the summary. With none, the hook's own one-sentence body is the whole truth. */
const DISCARD_WITH_DRAFTS_BODY = `${SUMMARY_DISCARD_BODY} Your pending comments stay in the review.`;

const DRAFTS_CHANGED =
  "Your pending comments have changed. Check them, then submit again.";

const sameDrafts = (
  shown: readonly ShownReviewDraft[],
  stored: readonly ShownReviewDraft[],
) =>
  shown.length === stored.length &&
  shown.every((s) => stored.some((d) => d.id === s.id && d.body === s.body));

/** Cancels the prompt `asked` holds, only while it is still the open one: once
 *  answered, the store's live request belongs to whoever asked next. */
function dropAsked(asked: RefObject<ConfirmRequest | null>) {
  const request = asked.current;
  asked.current = null;
  if (request !== null && useConfirm.getState().request === request)
    request.resolve(false, false);
}

/**
 * The dialog's `onOpenChange` for a parent that keeps one open flag across
 * entities and keys the dialog on `entityKey`: it acts only while `entityKey` is
 * still the parent's, so a post that settles after a switch never closes another
 * entity's dialog. A later instance of the SAME entity is `shownInstance`'s job.
 */
export function useEntityOpenChange(
  entityKey: string,
  setOpen: (open: boolean) => void,
): (open: boolean) => void {
  const live = useLatestRef(entityKey);
  return (open) => {
    if (live.current === entityKey) setOpen(open);
  };
}

/**
 * The dialog instance last SHOWN for each pull request (`repoPath#lens#number`):
 * a post's success closes the parent's flag only while its sender is still that
 * instance, so one shown since (a switch away and back, a remount) keeps its text.
 * An instance mounted while its tab is hidden is recorded once shown; until then
 * the previous one's success still closes the flag, as nobody has seen the new
 * one. Never deleted, since an `<Activity>` hide runs cleanups while the sender
 * stays mounted. Read in handlers and continuations only, never during render.
 */
const shownInstance = new Map<string, object>();

/** The pull requests with a submit under way, from its question to the end of its post. Every
 *  other dialog of the same one holds its Submit, in any checkout of the repository: their
 *  comments are the same ones, and stay stored until the post is through. */
const useSubmits = create<{ keys: readonly string[] }>(() => ({ keys: [] }));
const submitKey = (repo: string, lens: RemoteLens, number: number) =>
  `${knownStoreKey(repo)}#${lens}#${number}`;

/**
 * The submit-a-review dialog: a verdict radio (Comment always; Approve / Request
 * changes disabled-with-reason until the provider allows them), an optional summary
 * (REQUIRED for Request changes), and a submit that posts the pending drafts as
 * one batch review, unless the store no longer holds just the ones shown. On success
 * it closes (while it is still the instance shown for its PR), toasts the posted
 * count, then clears the drafts it sent; on error it stays open and shows the error's
 * one-line summary, which keeps a partial-posting headline from GitLab/Bitbucket
 * ahead of any rewrite. Usable with zero drafts too (a plain verdict + summary
 * review).
 */
export function SubmitReviewDialog({
  repoPath,
  number,
  open,
  onOpenChange,
  caps,
  remoteLabel,
  prNoun,
  lens,
  headHeldReason = null,
}: {
  repoPath: string;
  number: number;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  caps: { canApprove: boolean; canRequestChanges: boolean };
  remoteLabel: string;
  /** What this forge calls the item under review. */
  prNoun: PrNoun;
  /** The origin|upstream lens the parent PR view resolved. */
  lens: RemoteLens;
  /** Set while the diff on screen is an older head's, unproven, under a moved
   *  answer's check, or not yet answered for this target at all
   *  (`submitReviewHeadHold`, which also feeds the
   *  direct Approve and Request changes): Submit holds with this reason, and
   *  nothing else in the dialog does. */
  headHeldReason?: string | null;
}) {
  const drafts = useReviewDrafts(repoPath, lens, number);
  const submitReview = useSubmitReview(repoPath, lens);
  // Silent: the post already landed by the time this runs, so a clear failure is
  // reported below in words that say the drafts are still safe — not as a bare error.
  const clearDrafts = useClearReviewDrafts(repoPath, lens, { silent: true });
  const [verdict, setVerdict] = useState<ReviewVerdict>("comment");
  const [summary, setSummary] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Set before the first await, so the lock holds from the press, through the question to
  // the store, to the end of the post. A boolean suffices: the parent keys this per PR.
  const [sending, setSending] = useState(false);
  // The parent re-keys this dialog on the PR identity, so a switch can unmount it
  // mid-submit, past `handleOpenChange`'s pending guard. That takes away the inline
  // error (hence the catch's toast fallback) and `mutate`'s per-call callbacks
  // (hence `mutateAsync`). False while a tab hides the dialog too, so it is no
  // instance identity: that is `instance` below.
  const mounted = useRef(true);
  // One object for this instance's whole life; a remount under the same key gets
  // a new one. Recorded from a layout effect, in the commit that shows it and
  // before any press reaches it, with no cleanup (see `shownInstance`).
  const [instance] = useState(() => ({}));
  const instanceKey = `${repoPath}#${lens}#${number}`;
  useLayoutEffect(() => {
    shownInstance.set(instanceKey, instance);
  }, [instanceKey, instance]);
  // The prompt this dialog opened. It is repo-scoped, so it would outlive a
  // same-repo PR switch (which re-keys this dialog) or a parent-side close.
  const asked = useRef<ConfirmRequest | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      dropAsked(asked);
    };
  }, []);
  // A parent-side close skips `handleOpenChange`, so it ends the memory here too.
  useEffect(() => {
    if (open) return;
    dropAsked(asked);
    mayHavePosted.current = false;
  }, [open]);

  const draftList = drafts.data ?? [];
  const count = draftList.length;
  // Holds Submit: a list that nobody read, or an old one whose re-read failed, would post
  // the review without the comments it leaves out.
  const draftsUnread = isUnread(drafts) || drafts.isError;
  const { hostRef, retryRef } = useRetryFocusRescue(draftsUnread);
  // Clamp to a verdict whose radio is actually offered: a stale
  // `approve`/`request_changes` (e.g. caps changed while the dialog was closed,
  // or the option was never shown) must never submit. Comment is always offered.
  const verdictOffered =
    verdict === "comment" ||
    (verdict === "approve" && caps.canApprove) ||
    (verdict === "request_changes" && caps.canRequestChanges);
  const effectiveVerdict: ReviewVerdict = verdictOffered ? verdict : "comment";
  // Request changes must say why — GitHub/GitLab reject an empty-body one.
  const summaryRequired = effectiveVerdict === "request_changes";
  const summaryMissing = summaryRequired && summary.trim() === "";
  // Locks the dialog open, so it reads this mount's own writes: a submit an
  // earlier mount started (before a PR switch) must not trap a reopened dialog.
  const pending = submitReview.isPending || clearDrafts.isPending;
  const locked = pending || sending;
  // Holds Submit, so it reads the cache: the parent remounts this dialog per PR,
  // and a fresh observer would re-arm Submit beside a submit still posting. The
  // variables carry no lens, so the same number in the other lens holds too.
  const pendingWrites = usePendingPrWrites(repoPath);
  const ghHost = useForgeGhHost(repoPath);
  const submitInFlight = isPendingFor(
    pendingWrites,
    "submit-review",
    number,
    lens,
  );
  // Parked only when ALL matching submits are: a running one means work is
  // happening, so the hold says in-flight.
  const submitPaused =
    submitInFlight &&
    !isPendingFor(
      pendingWrites.filter((w) => !w.paused),
      "submit-review",
      number,
      lens,
    );
  // Until an earlier post's sent comments have left the list, a dialog left open
  // through that post's success would send them again. Also holds while the user's
  // own discard for this number runs, and during any read of the list (first
  // load, a retry, a re-read after an invalidation).
  const localReviewWrites = usePendingRepoWrites(
    LOCAL_REVIEW_WRITES_FAMILY,
    repoPath,
  );
  const sentLeaving =
    pendingWriteMatching(
      localReviewWrites,
      "clear-drafts",
      (v: ClearReviewDraftsVars) => v.number === number,
    ) !== undefined ||
    drafts.isFetching ||
    drafts.data === undefined;
  // A review sent now would leave out a comment being added, or post one as it was
  // before its edit or deletion.
  const writing = useWritingReviewDraft(repoPath, lens, number);
  // Keyed inside the selector, which runs on every render and every change of the store: the
  // repository can be looked up after the first render, outside React.
  const submitting = useSubmits((s) =>
    s.keys.includes(submitKey(repoPath, lens, number)),
  );
  // `locked` carries the press-time `sending`, so a second press before the
  // cache notification lands can't post the review twice.
  const submitHeld =
    locked ||
    submitInFlight ||
    sentLeaving ||
    writing ||
    submitting ||
    draftsUnread ||
    headHeldReason !== null;
  // Submit holds offline rather than park: a parked post keeps `pending` set,
  // which locks this dialog open until the connection returns.
  const offlineHold = useOfflineHold();
  // Both verdicts are gated on the same thing (`usePrCapabilities`): the host's
  // approve / request-changes wiring, which reads as unavailable until the forge
  // connection resolves. One reason serves both, and "connects" holds in every
  // reachable state: GitLab and Bitbucket both implement the verdicts
  // (forge/model.rs `for_provider`), so a false cap on them means disconnected,
  // and GitHub never reaches the disabled arm (`canWrite ||` at the call site).
  const unavailable = `available once GitDesktop connects to ${remoteLabel}`;
  // Set by a failure that may have posted part of this review, so the next
  // Submit asks first: a second post can duplicate its comments.
  const mayHavePosted = useRef(false);
  // submit() re-reads these after its awaits, when the press's render is stale.
  const live = useLatestRef({
    open,
    summaryMissing,
    submitHeld,
    headHeldReason,
    draftList,
    summary,
    effectiveVerdict,
  });

  // Every close this dialog makes resets its transient state, so a reopen never
  // shows a stale verdict/summary/error.
  function resetTransient() {
    setVerdict("comment");
    setSummary("");
    setError(null);
    mayHavePosted.current = false;
  }

  // The user's close, reached through `handleOpenChange`.
  function closeAndReset() {
    resetTransient();
    onOpenChange(false);
  }

  // The success close: it runs past the lock and asks nothing, and closes the
  // parent's flag only while this instance is still the one last shown for its
  // PR, so a newer instance of the same PR stays open with its text.
  function closeAfterPost() {
    resetTransient();
    if (shownInstance.get(instanceKey) === instance) onOpenChange(false);
  }

  // Refused while a submit runs: Escape, the X and a backdrop press can't be
  // disabled, so they reach here and stop.
  function handleOpenChange(next: boolean) {
    if (locked) return;
    if (next) onOpenChange(true);
    else closeAndReset();
  }

  const guard = useDiscardGuard({
    open,
    isDirty: () => !locked && summary.trim() !== "",
    prompt: {
      kind: "summary",
      body: count > 0 ? DISCARD_WITH_DRAFTS_BODY : "",
    },
    onOpenChange: handleOpenChange,
  });

  // A dialog that is gone, hidden or closed shows no line, so the failure rides a toast.
  function showFailure(e: unknown) {
    if (mounted.current && live.current.open) setError(presentError(e).summary);
    else toastError(e);
  }

  /** Whether the store holds just the comments this press would post: the shown list can
   *  be older than a save from another checkout. Says so when it doesn't, or can't tell. */
  async function areStored(shown: readonly ShownReviewDraft[]) {
    let failure: unknown;
    try {
      const stored = await storedDrafts(repoPath, lens, number);
      if (sameDrafts(shown, stored)) return true;
      failure = new Error(DRAFTS_CHANGED);
    } catch (e) {
      failure = new Error(
        `Your review wasn't submitted, because your pending comments couldn't be read. ${presentError(e).summary}`,
      );
    }
    void drafts.refetch();
    showFailure(failure);
    return false;
  }

  async function submit() {
    if (summaryMissing || submitHeld || refuseWhileOffline()) return;
    let state = { draftList, summary, effectiveVerdict };
    if (mayHavePosted.current) {
      const answer = useConfirm.getState().ask({
        title: "Submit this review again?",
        body: `The last attempt may have posted some or all of this review on ${remoteLabel}. Submitting again can post the same comments twice. Check the ${prNoun} first.`,
        confirmLabel: "Submit again",
        holdOffline: true,
      });
      // `ask` sets the request synchronously, so this is the one just opened.
      const mine = useConfirm.getState().request;
      asked.current = mine;
      const ok = await answer;
      if (asked.current === mine) asked.current = null;
      const now = live.current;
      if (
        !ok ||
        !mounted.current ||
        !now.open ||
        now.summaryMissing ||
        now.submitHeld ||
        refuseWhileOffline()
      )
        return;
      state = now;
    }
    setError(null);
    const comments: DraftCommentIn[] = state.draftList.map((d) => ({
      path: d.path,
      line: d.line,
      side: d.side,
      ...(d.startLine ? { startLine: d.startLine } : {}),
      body: d.body,
    }));
    const sent = state.draftList.map(({ id, body }) => ({ id, body }));
    const sentSummary = state.summary.trim() || undefined;
    let result: Awaited<ReturnType<typeof submitReview.mutateAsync>>;
    setSending(true);
    // Taken once: the question can find the repository under another key.
    const key = submitKey(repoPath, lens, number);
    useSubmits.setState((s) => ({ keys: [...s.keys, key] }));
    try {
      if (!(await areStored(state.draftList))) return;
      const held = live.current.headHeldReason;
      if (held !== null) {
        // Submit itself names it, where there is still one to read.
        if (!mounted.current || !live.current.open)
          toastError(new Error(`Your review wasn't submitted. ${held}`));
        return;
      }
      if (refuseWhileOffline()) return;
      result = await submitReview.mutateAsync({
        number,
        verdict: state.effectiveVerdict,
        summary: sentSummary,
        comments,
      });
    } catch (e) {
      // The post itself failed — keep the dialog open, Submit re-armed, and show
      // the error's one-line summary, partial-posting headline included. A tab hide
      // also ends in a toast while the dialog stays open, so `mayHavePosted` is set
      // either way. A verdict alone has nothing a second post could duplicate.
      // Limit: a "Posted 0 of N" or "Saved 0 of N" failure with no summary asks.
      mayHavePosted.current =
        (sentSummary !== undefined || comments.length > 0) &&
        reviewMayHavePosted(e);
      showFailure(e);
      return;
    } finally {
      setSending(false);
      useSubmits.setState((s) => ({
        keys: s.keys.filter((k) => k !== key),
      }));
    }
    // The review posted. From here Submit must NEVER re-arm — a second click
    // would double-post the batch. The sender always resets and toasts, whatever
    // the clear does next, and closes the parent's flag only while it is still the
    // instance last shown for its PR.
    closeAfterPost();
    toast.success(
      `Review submitted — ${result.posted} comment${result.posted === 1 ? "" : "s"} posted on ${remoteLabel}`,
    );
    // Clearing the (client-only) drafts is a best-effort cleanup AFTER the post
    // landed; a failure here can't un-post, so surface it as a non-blocking
    // warning pointing at the pending bar's Discard — never as a submit error.
    // It clears only what was sent, matched by id and body: a comment added or
    // edited since the press stays pending, and a post that sent none clears none.
    if (sent.length > 0) {
      clearDrafts
        .mutateAsync({ number, shown: sent })
        .catch(() =>
          toast.warning(
            "Review posted, but clearing the pending comments failed — discard them from the pending review bar so they aren't submitted again.",
          ),
        );
    }
  }

  return (
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      <DialogContent className="grid max-h-[85vh] sm:max-w-md">
        <DialogHeader className="min-w-0">
          <DialogTitle>Submit review</DialogTitle>
          <DialogDescription>
            {drafts.data === undefined || draftsUnread
              ? `Submits your verdict, your summary and any pending comments on ${remoteLabel}.`
              : count > 0
                ? `Submits your verdict and summary with ${count} pending comment${count === 1 ? "" : "s"} on ${remoteLabel}.`
                : `No pending comments — this submits your verdict and summary only on ${remoteLabel}.`}
          </DialogDescription>
        </DialogHeader>

        <div
          ref={hostRef}
          tabIndex={-1}
          className={cn(
            DIALOG_SCROLL_X_HIDDEN,
            "min-w-0 space-y-3 outline-none",
          )}
        >
          {draftsUnread && (
            <LoadFailed
              message="Couldn't load your pending comments."
              onRetry={() => void drafts.refetch()}
              retryRef={retryRef}
            />
          )}
          <RadioGroup
            aria-label="Review verdict"
            value={effectiveVerdict}
            onValueChange={(v) => setVerdict(v as ReviewVerdict)}
            className="gap-2 text-xs"
          >
            <VerdictOption
              value="comment"
              label="Comment"
              hint="leave feedback without an explicit approval"
            />
            <VerdictOption
              value="approve"
              label="Approve"
              hint="approve these changes"
              reason={caps.canApprove ? undefined : unavailable}
            />
            <VerdictOption
              value="request_changes"
              label="Request changes"
              hint="ask for changes before merging"
              reason={caps.canRequestChanges ? undefined : unavailable}
            />
          </RadioGroup>

          <MarkdownEditor
            aria-label="Review summary"
            placeholder={
              summaryRequired
                ? "Explain what changes you're requesting…"
                : "Add an optional summary…"
            }
            value={summary}
            onChange={setSummary}
            readOnly={locked}
            rows={4}
            textareaClassName="max-h-48 min-h-20 resize-y"
            hostedImages={hostedImagesFor(repoPath, ghHost)}
          />

          {error && (
            <p className="whitespace-pre-wrap break-words text-destructive">
              {error}
            </p>
          )}
        </div>

        <DialogFooter>
          <DisabledReasonButton
            variant="outline"
            disabled={locked}
            // Paused from the same observer as the lock it explains.
            reason={
              locked
                ? pendingWriteReason(submitReview.isPaused, ACT_PENDING_REASON)
                : undefined
            }
            onClick={guard.requestClose}
          >
            Cancel
          </DisabledReasonButton>
          <DisabledReasonButton
            disabled={summaryMissing || submitHeld || !!offlineHold}
            // The running submit outranks the offline hold; giving it a reason
            // keeps the button aria-disabled through either flip.
            reason={(() => {
              switch (true) {
                // Below a running submit, which explains its own lock.
                case headHeldReason !== null && !submitInFlight && !locked:
                  return headHeldReason;
                case summaryMissing:
                  return "A summary is required to request changes.";
                case submitInFlight:
                  return pendingWriteReason(submitPaused, ACT_PENDING_REASON);
                case draftsUnread && !locked:
                  return "Couldn't load your pending comments";
                case locked || sentLeaving || writing || submitting:
                  return ACT_PENDING_REASON;
                default:
                  return offlineHold;
              }
            })()}
            onClick={submit}
          >
            Submit review
          </DisabledReasonButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
