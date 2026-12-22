import {
  CaretDownIcon,
  CaretRightIcon,
  ChatCircleIcon,
  CheckIcon,
  CopyIcon,
  PencilSimpleIcon,
  TrashIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  captureSuccessorLanding,
  InlineConfirm,
  ignoreHeldEnter,
  revealFocusLanding,
  rowFormSwapKey,
  useConfirmSwapFocus,
} from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Markdown } from "@/components/markdown/markdown";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import {
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import {
  buildAiCommentBody,
  findSuspectRefs,
  REF_TRIGGERS,
} from "@/lib/ai/comment-branding";
import { clipTitleFromText } from "@/lib/clip-title";
import { copyText } from "@/lib/clipboard";
import { useForgeStatus, usePendingRepoWrites } from "@/lib/git/queries";
import type { RemoteLens } from "@/lib/git/types";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import {
  ACT_PENDING_REASON,
  COMMENT_POST_PENDING_REASON,
} from "@/lib/offline-writes";
import {
  REVIEW_HISTORY_WRITES_FAMILY,
  useClearReviews,
  useDeleteReview,
  useReviewHistory,
  useReviewPartials,
  useUpdateReviewText,
} from "@/lib/pulls/queries";
import {
  recordIncomplete,
  reviewPostConfirm,
  reviewPostedToast,
} from "@/lib/pulls/review-post-confirm";
import { stampReviewPosted } from "@/lib/pulls/review-posted-stamp";
import {
  isPartialReview,
  type PersistedReview,
  partialReviewReason,
  reviewNotices,
  reviewPostedAt,
  reviewText,
} from "@/lib/pulls/reviews-history";
import { useConfirm } from "@/lib/stores/confirm";
import { formatDuration, validEpochMs } from "@/lib/time";
import { toastError } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";
import { PR_SWITCH_LOADING_REASON } from "./PrMergeabilityBanner";
import { ThoughtsDisclosure } from "./ThoughtsDisclosure";

/** A row's trash button name, and with a "?" its delete prompt's title. */
const DELETE_LABEL: Record<"partial" | "review", string> = {
  partial: "Delete this kept partial output from history",
  review: "Delete this review from history",
};

/** Resolves a task after the prompt asked while `closesCompleted` read `before`
 *  finished closing, or another prompt took its place. Who holds focus then is
 *  the caller's to decide; this promises no focus return. */
function promptClosed(before: number): Promise<void> {
  const closed = (s: ReturnType<typeof useConfirm.getState>) =>
    s.closesCompleted !== before || s.request !== null;
  return new Promise((resolve) => {
    if (closed(useConfirm.getState())) {
      setTimeout(resolve, 0);
      return;
    }
    const unsubscribe = useConfirm.subscribe((s) => {
      if (!closed(s)) return;
      unsubscribe();
      setTimeout(resolve, 0);
    });
  });
}

/**
 * A review's warning sentences (steps the run skipped or was refused), one row per
 * distinct sentence, rendered as received. Shared by the live panel, the history
 * rows and the automated commit-review viewer. A review posted from the panel never
 * carries them; an automated review's comment discloses them on one line. In a
 * history row it sits outside the row's scrolling box, so it stays in view while
 * that text scrolls.
 */
export function ReviewNotices({
  notices,
  className,
}: {
  notices: readonly string[];
  className?: string;
}) {
  if (notices.length === 0) return null;
  return (
    <div className={cn("space-y-1", className)}>
      {[...new Set(notices)].map((notice) => (
        <p
          key={notice}
          className="flex items-start gap-1.5 text-xs text-warning"
        >
          <WarningIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>{notice}</span>
        </p>
      ))}
    </div>
  );
}

/**
 * The "Previous reviews" disclosure — past AI reviews for this PR (both modes) plus
 * any kept partial output from a run that stopped early, each expandable to its text.
 * The latest completed review per mode is what the next run feeds as soft context, so
 * those rows are **editable** ("trim before re-running"): deleting a false finding here
 * persists, and the trimmed text is what travels next round. Kept partials feed nothing,
 * so they offer no trim. Rows are arrow-key navigable; every text surface is
 * `ph-no-capture` (it quotes the user's source + AI output).
 */
export function ReviewHistory({
  repoPath,
  lens,
  prKind,
  prRef,
  onPost,
  posting,
  stale = false,
  conversationHoldReason = null,
  onShowsProse,
}: {
  repoPath: string;
  /** The origin|upstream lens the PR was opened under — a fork's two lenses keep
   *  separate histories for the same PR number. */
  lens: RemoteLens;
  prKind: "remote" | "local";
  prRef: string;
  /** The panel's post route; absent hides every row's Post. */
  onPost?: (body: string, opts?: { asBot?: boolean }) => void | Promise<void>;
  /** The PR view's comment write is in flight (shared with the live Post). */
  posting?: boolean;
  /** The PR view still renders a previously selected PR, so `prRef` may name
   *  another one's records: holds Post and every write of the history (delete,
   *  clear, saving a trim). Reading, copying and opening a trim stay live. */
  stale?: boolean;
  /** Why the conversation won't take a comment (locked or archived): holds Post
   *  with it. A post in flight outranks it; it outranks `stale`. */
  conversationHoldReason?: string | null;
  /** Reports whether an expanded saved review draws Markdown (the list open,
   *  the row expanded, not in its trim box, its text or thoughts non-blank),
   *  for the host's find availability; the host's prose watch decides whether
   *  folded thoughts leave anything to search. */
  onShowsProse?: (shown: boolean) => void;
}) {
  const queryClient = useQueryClient();
  // Stored review text cites `#N` the same way a live run does, so it linkifies
  // against this repo's forge.
  const provider = useForgeStatus(repoPath).data?.provider;
  const refs = provider ? { provider, repoPath, lens } : undefined;
  const history = useReviewHistory(repoPath, lens, prKind, prRef);
  const partials = useReviewPartials(repoPath, lens, prKind, prRef);
  const del = useDeleteReview(repoPath, lens, prKind, prRef);
  const clear = useClearReviews(repoPath, lens, prKind, prRef);
  const update = useUpdateReviewText(repoPath, lens, prKind, prRef);
  const [open, setOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  // The open trim's session: minted by startEdit, dropped by every close.
  // Cancel and the row headers hold during a save; the session still keeps a
  // settle from closing a newer trim.
  const editSessionRef = useRef<object | null>(null);
  // The trim save in flight from its press (the cache hold lands a notification
  // later): a compare-and-clear token naming its scope and record, since this
  // disclosure outlives a PR switch.
  const [ownSave, setOwnSave] = useState<{ scope: string; id: string } | null>(
    null,
  );
  // The action a guarded trim close runs after it closes (a header press);
  // consumed only by the trim guard's close.
  const afterEditClose = useRef<(() => void) | null>(null);
  const trimBaseline = useTextBaseline<"text">();
  const [confirmingClear, setConfirmingClear] = useState(false);
  // The row whose post is in flight: a click-time object token, cleared
  // compare-and-clear. It resets on a scope switch: RemotePrView's `posting` is per
  // PR, so a return to the posting PR is still held by `posting`.
  const [postingFor, setPostingFor] = useState<{ id: string } | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  // A deleted row hands focus to the next row's toggle, else the previous
  // row's (never another Trash); a clear or last delete unmounts all of this,
  // landing on the panel's provider picker (never Review, whose Enter runs).
  const swapFocus = useConfirmSwapFocus();
  // The PR views swap pull requests without remounting this disclosure, so its
  // armed Clear confirm belongs to one review scope: it resets on a switch (a
  // render-time adjustment), and a clear settling after one leaves the next
  // scope's confirm alone.
  const scopeKey = `${repoPath}#${lens}#${prKind}#${prRef}`;
  const scopeKeyRef = useLatestRef(scopeKey);
  const holdRef = useLatestRef(conversationHoldReason);
  const staleRef = useLatestRef(stale);
  // The confirm host is app-level, so a dialog can outlive this disclosure,
  // whose refs then freeze at the scope it left.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [lastScopeKey, setLastScopeKey] = useState(scopeKey);
  if (scopeKey !== lastScopeKey) {
    setLastScopeKey(scopeKey);
    setConfirmingClear(false);
    setPostingFor(null);
  }
  // The clear and trim holds, read from the cache by review scope: this disclosure
  // outlives a PR switch, and the cache keeps a write another scope started (or a
  // return to this one mid-write) apart. The trim's save also holds from its press
  // (`ownSave`); the clear takes no click-time slot, since a second press before
  // the cache notification lands repeats the same idempotent clear.
  const historyWrites = usePendingRepoWrites(
    REVIEW_HISTORY_WRITES_FAMILY,
    repoPath,
    [lens, prKind, prRef],
  );
  // Whole-scope writes: the key already names the PR, and a clear sends no
  // variables to match on.
  const clearing = historyWrites.some((w) => w.kind === "clear");
  const saving = historyWrites.some((w) => w.kind === "update");
  // LocalPrView's `posting` covers every update write on the PR, not only comments.
  const postPendingReason =
    prKind === "local" ? ACT_PENDING_REASON : COMMENT_POST_PENDING_REASON;

  // ONE list: completed reviews and kept partial runs interleave by time, so the
  // disclosure, its count, and the arrow-key walk all cover every stored record — a PR
  // whose only record is a kept partial still gets its row (and its Clear).
  const partialRecords = partials.data ?? [];
  const records = [...(history.data ?? []), ...partialRecords].sort(
    (a, b) => b.finishedAt - a.finishedAt,
  );
  const recordsRef = useLatestRef(records);

  function closeEdit() {
    editSessionRef.current = null;
    afterEditClose.current = null;
    setEditingId(null);
  }

  function startEdit(id: string, text: string) {
    editSessionRef.current = {};
    // The seed, never the stored text a re-read can change.
    trimBaseline.mark({ text });
    setExpandedId(id);
    setEditingId(id);
    setDraft(text);
  }

  const trimSending =
    saving ||
    (ownSave !== null &&
      ownSave.scope === scopeKey &&
      ownSave.id === editingId);
  // A trim of a record this list doesn't show (another PR's, or a hidden
  // list) renders nothing, so it never asks.
  const editShowing =
    open && editingId !== null && records.some((r) => r.id === editingId);
  const editGuard = useDiscardGuard({
    open: editShowing,
    isDirty: () => trimBaseline.changed({ text: draft }),
    prompt: {
      kind: "changes",
      body: "The review keeps its current findings.",
    },
    onOpenChange: (next) => {
      if (next) return;
      // Read before closeEdit clears it.
      const then = afterEditClose.current;
      closeEdit();
      then?.();
    },
  });
  // One reason node for every row header, held while a trim saves.
  const headerHold = useDisabledReason({
    disabled: trimSending,
    reason: ACT_PENDING_REASON,
  });
  // One reason node for every row's trash button, held while `stale`.
  const trashHold = useDisabledReason({
    disabled: stale,
    reason: PR_SWITCH_LOADING_REASON,
  });
  // `find`, not the id alone: the id survives a PR switch, and another PR's list
  // must not count it.
  const expandedRecord =
    open && expandedId !== null && editingId !== expandedId
      ? records.find((r) => r.id === expandedId)
      : undefined;
  const showsProse =
    expandedRecord !== undefined &&
    (reviewText(expandedRecord).trim() !== "" ||
      Boolean(expandedRecord.thoughts?.trim()));
  // Layout phase, so the host's find bar closes before a collapse paints. The
  // cleanup reports false (an unmount or `<Activity>` hide); the next setup
  // re-reports, so a dependency change or a show ends on the live value.
  useLayoutEffect(() => {
    onShowsProse?.(showsProse);
    return () => onShowsProse?.(false);
  }, [onShowsProse, showsProse]);
  // Once per trim session, after the box's own focus landing (refs attach
  // before layout effects): shows the whole edit block, Save row included. The
  // latch keeps a re-render or an `<Activity>` show from scrolling it back.
  const sectionRef = useRef<HTMLDivElement>(null);
  const revealedTrim = useRef<object | null>(null);
  useLayoutEffect(() => {
    const session = editSessionRef.current;
    if (editingId === null || session === revealedTrim.current) return;
    const form =
      sectionRef.current?.querySelector<HTMLElement>("[data-trim-form]");
    if (!form) return;
    revealedTrim.current = session;
    revealFocusLanding(form);
  }, [editingId]);
  if (records.length === 0) return null;

  function requestEditClose(then: (() => void) | null) {
    afterEditClose.current = then;
    editGuard.requestClose();
  }

  // Closes the trim (asking first while it is on screen), then runs `action`.
  function afterTrimCloses(action: () => void) {
    if (!editShowing) {
      closeEdit();
      action();
      return;
    }
    requestEditClose(action);
  }

  function toggleExpand(id: string) {
    if (trimSending) return;
    afterTrimCloses(() => setExpandedId((cur) => (cur === id ? null : id)));
  }

  // Awaited rather than per-call mutate callbacks: an `<Activity>` tab hide tears
  // this observer's subscription down mid-write, and react-query drops per-call
  // callbacks once an observer has no listeners — the edit row would stay open and
  // the confirm would stay armed. The catches do nothing: neither this surface nor
  // the shared review-history mutation has a failure surface.
  async function saveEdit(id: string) {
    if (stale) return;
    const session = editSessionRef.current;
    const mine = { scope: scopeKey, id };
    setOwnSave(mine);
    try {
      await update.mutateAsync({ id, text: draft });
      if (editSessionRef.current === session) closeEdit();
    } catch {
      // No failure surface (see above).
    } finally {
      setOwnSave((cur) => (cur === mine ? null : cur));
    }
  }

  async function clearHistory() {
    if (stale) return;
    const startedFor = scopeKey;
    try {
      await clear.mutateAsync(undefined);
    } catch {
      // No failure surface (see above).
    } finally {
      if (startedFor === scopeKeyRef.current) setConfirmingClear(false);
    }
  }

  // Asks first, then deletes once the prompt has closed, so a confirmed delete
  // leaves from the trash button and its focus lands as the swap ref places it.
  // Only while the panel is mounted under the review scope the ask started in
  // (repository, lens and PR), its list still holds the record (a refetch may
  // drop it under the prompt) and the view paints the selected PR.
  async function deleteRecord(r: PersistedReview) {
    if (stale) return;
    const startedFor = scopeKey;
    // A refetch that drops the row under the prompt takes its trash along, so
    // the dialog's focus return lands on nothing or on an earlier opener still
    // mounted; its successors are read now, while the row is still there.
    const section = sectionRef.current;
    const landSuccessor =
      section === null
        ? null
        : captureSuccessorLanding(
            section.querySelector(`[data-row="${CSS.escape(r.id)}"]`) ??
              section,
          );
    const before = useConfirm.getState().closesCompleted;
    const asking = useConfirm.getState().ask({
      title: `${DELETE_LABEL[isPartialReview(r) ? "partial" : "review"]}?`,
      body: "This can't be undone.",
      confirmLabel: "Delete",
      confirmVariant: "destructive",
    });
    const prompted = useConfirm.getState().request !== null;
    const confirmed = await asking;
    if (prompted) await promptClosed(before);
    if (!mountedRef.current || scopeKeyRef.current !== startedFor) return;
    // Before the stale check: the dropped row's focus is owed either way,
    // except under a newer prompt, which owns focus.
    if (!recordsRef.current.some((x) => x.id === r.id)) {
      if (useConfirm.getState().request === null) landSuccessor?.();
      return;
    }
    if (!confirmed || staleRef.current) return;
    await del.mutateAsync(r.id).catch(toastError);
  }

  // Posts a stored record as a PR comment. Never touches the live run: no reset, no
  // review-store write — a run may be streaming beside this. Every value the
  // continuation writes with is pinned here, before the confirm's await.
  async function postRecord(r: PersistedReview) {
    const text = reviewText(r);
    if (
      !onPost ||
      postingFor !== null ||
      posting ||
      conversationHoldReason !== null ||
      stale ||
      !text.trim()
    )
      return;
    const record = r;
    const repo = repoPath;
    const kind = prKind;
    const ref = prRef;
    const scopeLens = lens;
    const post = onPost;
    const startedFor = scopeKey;
    // Same wiring as the live post: a local PR posts into app data, where no forge
    // cross-reference exists; GitLab alone honors the `\#N` escape (measured).
    const suspectRefs =
      kind === "remote"
        ? findSuspectRefs(
            text,
            provider ? REF_TRIGGERS[provider] : undefined,
            provider !== "gitlab",
          )
        : [];
    const confirm = reviewPostConfirm({
      incomplete: recordIncomplete(record),
      already: reviewPostedAt(record) !== undefined,
      suspectRefs,
    });
    if (confirm) {
      if (!(await useConfirm.getState().ask(confirm))) return;
      // Read fresh: the dialog's answer counts only for the PR still selected
      // and shown here (mounted, no hold, not stale, same scope).
      if (
        !mountedRef.current ||
        holdRef.current !== null ||
        staleRef.current ||
        scopeKeyRef.current !== startedFor
      )
        return;
    }
    const token = { id: record.id };
    setPostingFor(token);
    // The RECORD's mode and model, never the live run's.
    const body = buildAiCommentBody({
      kind: record.mode === "security" ? "security audit" : "review",
      model: record.model || "model",
      automated: false,
      text,
    });
    try {
      await post(body, { asBot: true });
      // The row is released without waiting on the store write: the stamp's
      // optimistic patch already makes the next Post ask first.
      stampReviewPosted(queryClient, {
        repo,
        lens: scopeLens,
        kind,
        ref,
        id: record.id,
      });
      toast.success(reviewPostedToast(record.mode));
    } catch {
      // The PR view surfaces the failure; no stamp, no toast.
    } finally {
      setPostingFor((cur) => (cur === token ? null : cur));
    }
  }

  const onKeyDown = listKeyboardNav({
    items: records,
    activeIndex,
    onActivate: (_item, to) => setActiveIndex(to),
    rowKey: (r) => r.id,
    ignoreTextEntry: true,
  });

  return (
    <div ref={sectionRef} data-confirm-section className="text-xs">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="flex items-center gap-1 text-muted-foreground hover:text-foreground"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? (
            <CaretDownIcon className="size-3" />
          ) : (
            <CaretRightIcon className="size-3" />
          )}
          Previous reviews ({records.length})
        </button>
        {open &&
          (confirmingClear ? (
            <span className="ml-auto flex items-center gap-1">
              {/* Clearing takes the kept partials with it (the store's filter carries no
                  phase test), so say so whenever there is one to lose. */}
              <InlineConfirm
                size="xs"
                actLabel="Clear"
                prompt={
                  partialRecords.length > 0
                    ? "Clear this PR's history, including the kept partial output?"
                    : "Clear this PR's history?"
                }
                pending={clearing}
                // Unset while a clear runs, so its pending reason shows.
                heldReason={
                  stale && !clearing ? PR_SWITCH_LOADING_REASON : undefined
                }
                swapFocusRef={swapFocus("clear")}
                onCancel={() => setConfirmingClear(false)}
                onAct={() => void clearHistory()}
              />
            </span>
          ) : (
            <DisabledReasonButton
              ref={swapFocus("clear")}
              data-confirm-fallback
              variant="ghost"
              size="xs"
              wrapperClassName="ml-auto"
              className="text-muted-foreground"
              disabled={stale}
              reason={PR_SWITCH_LOADING_REASON}
              onClick={() => setConfirmingClear(true)}
            >
              Clear history
            </DisabledReasonButton>
          ))}
      </div>

      {headerHold.blockedReason !== null && (
        <span id={headerHold.reasonId} hidden>
          {headerHold.blockedReason}
        </span>
      )}
      {trashHold.blockedReason !== null && (
        <span id={trashHold.reasonId} hidden>
          {trashHold.blockedReason}
        </span>
      )}
      {open && (
        <div role="list" className="mt-1 space-y-1" onKeyDown={onKeyDown}>
          {records.map((r) => {
            const expanded = expandedId === r.id;
            const editing = editingId === r.id;
            // Total run duration — only on records with both stamps and a
            // positive span. Note: records saved before the runtime-display
            // change stamped `startedAt` at enqueue (queue wait included);
            // newer ones stamp at run start — historical durations mix the two.
            // `validEpochMs`, not `typeof === "number"`: this shares the
            // timestamp's gate so that duration present ⇒ `finishedAt` renders,
            // and the "·" below can never dangle. Only that direction holds —
            // a valid stamp with no positive span shows the time alone.
            const duration =
              validEpochMs(r.startedAt) &&
              validEpochMs(r.finishedAt) &&
              r.finishedAt - r.startedAt > 0
                ? formatDuration(r.finishedAt - r.startedAt)
                : null;
            const partial = isPartialReview(r);
            const postedAt = reviewPostedAt(r);
            const postable = Boolean(onPost) && reviewText(r).trim() !== "";
            return (
              <div
                key={r.id}
                role="listitem"
                data-confirm-row
                className="border"
              >
                <div className="flex items-center gap-2 px-2 py-1">
                  <button
                    type="button"
                    data-row={r.id}
                    data-confirm-swap
                    className={cn(
                      "flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-left",
                      ARIA_DISABLED_CLASS,
                    )}
                    aria-expanded={expanded}
                    aria-disabled={headerHold.nativeProps["aria-disabled"]}
                    aria-describedby={headerHold.describedBy}
                    title={headerHold.wrapperTitle}
                    onFocus={() =>
                      setActiveIndex(records.findIndex((x) => x.id === r.id))
                    }
                    onClick={() => toggleExpand(r.id)}
                  >
                    {expanded ? (
                      <CaretDownIcon className="size-3 shrink-0" />
                    ) : (
                      <CaretRightIcon className="size-3 shrink-0" />
                    )}
                    <Badge variant="secondary" className="shrink-0">
                      {r.mode === "security" ? "Security" : "Review"}
                    </Badge>
                    {/* Says in words what the tone shows — kept output is not a review. */}
                    {partial && (
                      <Badge
                        variant="outline"
                        className="shrink-0 border-warning/40 bg-warning/10 text-warning"
                      >
                        {partialReviewReason(r).timedOut
                          ? "Timed out — partial output"
                          : "Stopped early"}
                      </Badge>
                    )}
                    <span
                      className="min-w-0 truncate font-mono text-muted-foreground"
                      onMouseEnter={clipTitleFromText}
                    >
                      {r.model || "model"}
                    </span>
                    <span className="ml-auto flex shrink-0 items-center gap-1 text-muted-foreground">
                      {duration && (
                        <>
                          <span className="tabular-nums">{duration}</span>
                          <span aria-hidden>·</span>
                        </>
                      )}
                      {validEpochMs(r.finishedAt) && (
                        <span>
                          <RelativeTime
                            date={new Date(r.finishedAt).toISOString()}
                          />
                        </span>
                      )}
                    </span>
                  </button>
                  {/* The wrapper carries the held hover text: the held button
                      takes no pointer events. */}
                  <span
                    className={cn(
                      "inline-flex shrink-0",
                      trashHold.blockedReason !== null && "cursor-not-allowed",
                    )}
                    title={trashHold.wrapperTitle}
                  >
                    <button
                      ref={swapFocus(r.id)}
                      type="button"
                      aria-label={DELETE_LABEL[partial ? "partial" : "review"]}
                      aria-disabled={trashHold.nativeProps["aria-disabled"]}
                      aria-describedby={trashHold.describedBy}
                      className={cn(
                        "text-muted-foreground hover:text-destructive",
                        ARIA_DISABLED_CLASS,
                      )}
                      onKeyDown={ignoreHeldEnter}
                      onClick={() => void deleteRecord(r)}
                    >
                      <TrashIcon className="size-3.5" />
                    </button>
                  </span>
                </div>

                {expanded && (
                  <div className="ph-no-capture border-t p-2">
                    {editing ? (
                      // Keyed: the other branch is an unkeyed fragment, so its
                      // first div would reuse this one and drop Cancel before
                      // the swap ref's cleanup reads where focus was.
                      <div
                        key="trim"
                        ref={swapFocus(rowFormSwapKey("edit", r.id))}
                        data-trim-form
                        className="space-y-2"
                      >
                        {/* A fixed cap, not the long-form one: the box grows
                            with its text, so uncapped it would put Save a
                            whole review below the caret in the header. A short
                            pane caps it lower, so the box and its Save row fit
                            a pane whose scrollport has room for both; a smaller
                            one (an open Find bar) shows the box from its top
                            and Save scrolls in when Tab reaches it. */}
                        {/* Shares the swap ref and attaches before the
                            container, so the box takes focus from the Trim
                            press that opened it. */}
                        <Textarea
                          ref={swapFocus(rowFormSwapKey("edit", r.id))}
                          value={draft}
                          readOnly={trimSending}
                          onChange={(e) => setDraft(e.target.value)}
                          rows={8}
                          className="max-h-72 min-h-24 resize-y font-mono text-xs short-pane:max-h-40"
                          aria-label="Edit the previous review's findings"
                        />
                        <div className="flex items-center gap-2">
                          <DisabledReasonButton
                            size="xs"
                            disabled={trimSending || stale}
                            reason={
                              trimSending
                                ? ACT_PENDING_REASON
                                : PR_SWITCH_LOADING_REASON
                            }
                            onClick={() => void saveEdit(r.id)}
                          >
                            Save
                          </DisabledReasonButton>
                          <DisabledReasonButton
                            variant="ghost"
                            size="xs"
                            disabled={trimSending}
                            reason={ACT_PENDING_REASON}
                            onClick={() => requestEditClose(null)}
                          >
                            Cancel
                          </DisabledReasonButton>
                          <span className="text-muted-foreground">
                            Trimmed text is what the next review builds on.
                          </span>
                        </div>
                      </div>
                    ) : (
                      <>
                        <ReviewNotices
                          notices={reviewNotices(r)}
                          className="mb-1"
                        />
                        {/* Capped + self-scrolling: an expanded review is arbitrarily long,
                            and this disclosure sits in the panel's header, which shares
                            the panel's height with the review output. A short pane
                            drops the cap: the whole panel scrolls as one there. */}
                        <div className="max-h-64 overflow-y-auto short-pane:max-h-none short-pane:overflow-visible">
                          <Markdown refs={refs}>{reviewText(r)}</Markdown>
                          {r.thoughts?.trim() && (
                            <ThoughtsDisclosure thoughts={r.thoughts} />
                          )}
                        </div>
                        {postable && postedAt !== undefined && (
                          <div className="mt-1 flex items-center gap-1 text-muted-foreground">
                            <CheckIcon className="size-3 shrink-0" />
                            <span>
                              Posted to the conversation{" "}
                              <RelativeTime
                                date={new Date(postedAt).toISOString()}
                              />
                            </span>
                          </div>
                        )}
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {/* ONE element across the posted flip, so focus stays on it
                              when the stamp lands; posted, it drops its emphasis. */}
                          {postable && (
                            <DisabledReasonButton
                              variant={
                                postedAt === undefined ? "outline" : "ghost"
                              }
                              size="xs"
                              className={
                                postedAt === undefined
                                  ? undefined
                                  : "text-muted-foreground"
                              }
                              disabled={
                                postingFor !== null ||
                                posting ||
                                conversationHoldReason !== null ||
                                stale
                              }
                              reason={
                                postingFor !== null || posting
                                  ? postPendingReason
                                  : (conversationHoldReason ??
                                    PR_SWITCH_LOADING_REASON)
                              }
                              onClick={() => void postRecord(r)}
                            >
                              {postingFor?.id === r.id ? (
                                <Spinner data-icon="inline-start" />
                              ) : (
                                <ChatCircleIcon data-icon="inline-start" />
                              )}
                              {postedAt === undefined
                                ? "Post as comment"
                                : "Post again"}
                            </DisabledReasonButton>
                          )}
                          {/* Kept output feeds no later run, so it gets no trim — only the
                              copy path, since it may be the only copy left. */}
                          {!partial && (
                            <Button
                              ref={swapFocus(rowFormSwapKey("edit", r.id))}
                              variant="ghost"
                              size="xs"
                              className="text-muted-foreground"
                              onKeyDown={ignoreHeldEnter}
                              onClick={() =>
                                afterTrimCloses(() =>
                                  startEdit(r.id, reviewText(r)),
                                )
                              }
                            >
                              <PencilSimpleIcon data-icon="inline-start" />
                              Trim before re-running
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="xs"
                            className="text-muted-foreground"
                            onClick={() =>
                              copyText(
                                reviewText(r),
                                partial
                                  ? "Partial output copied"
                                  : "Review copied",
                              )
                            }
                          >
                            <CopyIcon data-icon="inline-start" />
                            Copy
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
