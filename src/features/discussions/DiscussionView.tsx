import {
  ArrowSquareOutIcon,
  CaretUpIcon,
  CheckCircleIcon,
  DotsThreeIcon,
} from "@phosphor-icons/react";
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Markdown } from "@/components/markdown/markdown";
import { hostedImagesFor } from "@/components/markdown/markdown-images";
import {
  MarkdownEditor,
  type MarkdownEditorHandle,
} from "@/components/markdown-editor";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useDiscardGuard } from "@/components/use-discard-guard";
import { CommentComposer } from "@/features/conversations/CommentComposer";
import {
  DegradedListNotice,
  useRetryFocusRescue,
} from "@/features/conversations/ConversationListPanel";
import { ConversationScrollArea } from "@/features/conversations/ConversationScrollArea";
import { DeleteCommentDialog } from "@/features/conversations/DeleteCommentDialog";
import {
  DescriptionReactions,
  reactionsWaitReason,
} from "@/features/conversations/DescriptionReactions";
import { LabelsPopover } from "@/features/conversations/LabelsPopover";
import { makeQuoteReply } from "@/features/conversations/quoteReply";
import {
  detailNoticeMessage,
  offlinePendingMessage,
  refreshFailed,
  resolveDetailPane,
} from "@/features/conversations/remote-section-state";
import {
  AuthorAvatar,
  hasVisibleBody,
  Thread,
} from "@/features/conversations/Thread";
import { useMentionCandidates } from "@/features/conversations/useMentionCandidates";
import { useThreadJumpHotkeys } from "@/features/conversations/useThreadJumpHotkeys";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { useFindScope } from "@/features/find/use-find-scope";
import { ScopeRefreshHint } from "@/features/repo-settings/ScopeRefreshHint";
import { copyText } from "@/lib/clipboard";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
  resetDetailColumn,
} from "@/lib/detail-column";
import { presentError } from "@/lib/error-summary";
import { focusIsLost } from "@/lib/focus-lost";
import type {
  DiscussionCloseReason,
  DiscussionLockReason,
  MinimizeReason,
} from "@/lib/git/api";
import {
  DISCUSSION_WRITES_FAMILY,
  type DiscussionWriteVars,
  pendingDiscussionWrite,
  pendingWriteMatching,
  repoKeys,
  useAddDiscussionComment,
  useCloseDiscussion,
  useDeleteDiscussion,
  useDeleteDiscussionComment,
  useDiscussionDetails,
  useDiscussionReactions,
  useLockDiscussion,
  useMarkDiscussionAnswer,
  useMinimizeComment,
  usePendingDiscussionUpvote,
  usePendingRepoWrites,
  useReopenDiscussion,
  useToggleDiscussionUpvote,
  useToggleReaction,
  useUnlockDiscussion,
  useUnminimizeComment,
  useUpdateDiscussionComment,
} from "@/lib/git/queries";
import type { PrThreadOut } from "@/lib/git/types";
import { eventToBinding, SUBMIT_HINT } from "@/lib/hotkeys/binding";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import {
  ACT_PENDING_REASON,
  COMMENT_DELETE_PENDING_REASON,
  COMMENT_POST_PENDING_REASON,
  OFFLINE_ITEM_REASON,
  pendingItemReason,
  pendingWriteReason,
  RIDING_COMMENT_CLOSE_HELD,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { useConfirm } from "@/lib/stores/confirm";
import { refuseIfSwitched } from "@/lib/stores/notifications";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";
import { parseableDate } from "@/lib/time";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useKeyedEntityState } from "@/lib/use-keyed-entity-state";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { cn } from "@/lib/utils";

/** A discussion comment/reply shares the conversation shape minus review state. */
function toThread(c: {
  author: string;
  body: string;
  date: string;
  id: string;
  url?: string;
  viewerDidAuthor: boolean;
  isMinimized: boolean;
  minimizedReason: string;
}): PrThreadOut {
  return {
    author: c.author,
    // Discussions are GitHub-only, so the avatar is login-derived on the frontend.
    authorAvatarUrl: "",
    state: "",
    body: c.body,
    date: c.date,
    id: c.id,
    url: c.url ?? "",
    viewerDidAuthor: c.viewerDidAuthor,
    isMinimized: c.isMinimized,
    minimizedReason: c.minimizedReason,
    // Discussion comments belong to no review.
    reviewId: "",
  };
}

/** GitHub's discussion lock reasons (menu label → GraphQL LockReason). */
const LOCK_REASONS: [string, DiscussionLockReason | null][] = [
  ["No reason", null],
  ["Off-topic", "OFF_TOPIC"],
  ["Resolved", "RESOLVED"],
  ["Spam", "SPAM"],
  ["Too heated", "TOO_HEATED"],
];

const CLOSE_REASONS: [string, DiscussionCloseReason][] = [
  ["Resolved", "RESOLVED"],
  ["Outdated", "OUTDATED"],
  ["Duplicate", "DUPLICATE"],
];

/** Which comment the reply box is open under, and the text typed into it —
 *  one value so both travel together per discussion. */
type ReplyDraft = { targetId: string | null; body: string };
const EMPTY_REPLY: ReplyDraft = { targetId: null, body: "" };

/** The `useDisabledReason` contract on a plain `<button>` — the chip carries its
 *  own sizing, which none of the vendored Button's sizes match (same arm as
 *  `ReactionButton`, which it sits beside). */
function UpvoteButton({
  count,
  active,
  onClick,
  disabled,
  reason,
}: {
  count: number;
  active: boolean;
  onClick: () => void;
  disabled?: boolean;
  /** Why the toggle is held — shown and announced while `disabled` holds.
   *  Absent leaves a native disable, which explains nothing. */
  reason?: string | null;
}) {
  const title = active ? "Remove upvote" : "Upvote";
  const { blockedReason, reasonId, wrapperTitle, describedBy, nativeProps } =
    useDisabledReason({ disabled, reason, title, onClick });

  return (
    <span
      className={cn("inline-flex", blockedReason && "cursor-not-allowed")}
      title={wrapperTitle}
    >
      <button
        {...nativeProps}
        type="button"
        aria-label={`Upvote, ${count}`}
        aria-pressed={active}
        aria-describedby={describedBy}
        title={title}
        className={cn(
          ARIA_DISABLED_CLASS,
          "flex items-center gap-1 border px-1.5 py-0.5 text-[11px] tabular-nums transition-colors",
          active
            ? "border-primary bg-primary/10 text-foreground"
            : "text-muted-foreground hover:bg-muted/60",
        )}
      >
        <CaretUpIcon className="size-3" weight="bold" />
        {count}
      </button>
      {blockedReason ? (
        <span id={reasonId} className="sr-only">
          {blockedReason}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Read + write view for a GitHub Discussion: header (labels, reference-in-new-
 * issue), body, the two-level thread (comments + nested replies), upvotes,
 * reactions, a comment composer, threaded replies, mark-as-answer, and comment
 * edit/delete/hide.
 */
export function DiscussionView({
  repoPath,
  number,
}: {
  repoPath: string;
  number: number;
}) {
  const details = useDiscussionDetails(repoPath, number);
  // Discussions are a GitHub-only surface, and one that never carries the
  // origin/upstream lens — the parent's discussions aren't reachable from here.
  const mentions = useMentionCandidates({
    repoPath,
    lens: "origin",
    provider: "github",
  });
  // The RENDERED discussion's reactions: a placeholder body must not show the
  // selected discussion's reactions under it.
  const reactions = useDiscussionReactions(
    repoPath,
    details.isPlaceholderData && details.data ? details.data.number : number,
  );
  const addComment = useAddDiscussionComment(repoPath);
  const markAnswer = useMarkDiscussionAnswer(repoPath);
  const updateComment = useUpdateDiscussionComment(repoPath);
  const deleteComment = useDeleteDiscussionComment(repoPath);
  const minimizeComment = useMinimizeComment(repoPath);
  const unminimizeComment = useUnminimizeComment(repoPath);
  const toggleUpvoteMutation = useToggleDiscussionUpvote(repoPath);
  // Read from the mutation cache by discussion, so a toggle still pending on the
  // one the viewer returns to keeps holding it.
  const upvotePending = usePendingDiscussionUpvote(repoPath, number);
  const toggleReactionMutation = useToggleReaction(repoPath, "discussion");
  const lockDiscussion = useLockDiscussion(repoPath);
  const unlockDiscussion = useUnlockDiscussion(repoPath);
  // Every write's pending state per discussion, from the cache: this view outlives
  // a discussion switch, and an observer tracks only its latest call.
  const discussionWrites = usePendingRepoWrites(
    DISCUSSION_WRITES_FAMILY,
    repoPath,
  );
  const closeDiscussion = useCloseDiscussion(repoPath);
  const reopenDiscussion = useReopenDiscussion(repoPath);
  const deleteDiscussion = useDeleteDiscussion(repoPath);
  const setRepoTab = useUiStore((s) => s.setRepoTab);
  const setPendingIssueDraft = useUiStore((s) => s.setPendingIssueDraft);
  const selectDiscussion = useUiStore((s) => s.selectDiscussion);
  const selectedDiscussion = useUiStore((s) => s.selectedDiscussion);
  // Set while offline. Close, lock and delete hold on it at the press; the
  // composer, answer and upvote writes are left to park, and their reasons say so.
  const offlineHold = useOfflineHold();

  const composerRef = useRef<MarkdownEditorHandle>(null);
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(
    null,
  );
  const [deletingDiscussion, setDeletingDiscussion] = useState(false);
  // The repo is part of the identity because discussion numbers repeat across
  // repos.
  const discussionIdentity = `${repoPath}#${number}`;
  const compose = useKeyedEntityState(discussionIdentity, "");
  const reply = useKeyedEntityState(
    discussionIdentity,
    EMPTY_REPLY,
    (v) => v.targetId === null && v.body === "",
  );
  // The reply this view is posting, from the press: the cache's `commenting`
  // shows it one notification late. Keyed by discussion and comment, since the
  // view outlives a discussion switch.
  const [replySending, setReplySending] = useState<{
    identity: string;
    targetId: string;
  } | null>(null);
  const replySendingRef = useRef<{ identity: string; targetId: string } | null>(
    null,
  );
  // A different discussion must never inherit this one's delete confirm — a
  // render-time state adjustment, not an effect.
  const [lastIdentity, setLastIdentity] = useState(discussionIdentity);
  if (discussionIdentity !== lastIdentity) {
    // Reply drafts reset on switch, unlike the compose draft: the reply box
    // autoFocuses, so a restored one would steal focus and scroll on return.
    reply.clearFor(lastIdentity);
    setLastIdentity(discussionIdentity);
    setDeletingCommentId(null);
    setDeletingDiscussion(false);
  }
  // Live identity for write continuations: one started on a discussion the user
  // has since left must not close the next one's confirm.
  const discussionIdentityRef = useLatestRef(discussionIdentity);

  const onError = (e: unknown) => toastError(e);
  const d = details.data;

  const threadActive =
    selectedDiscussion?.number === number && !!d && !details.isPlaceholderData;
  const jumpRef = useThreadJumpHotkeys(threadActive);
  const visitKey = useRepoVisitKey(repoPath);
  const find = useFindScope({
    scopeKey: `${visitKey}:${number}`,
    available: threadActive,
    rowPad: "px-4",
    revealInScrollHost: true,
  });
  // The palette's route to the comment box, so reaching it never depends on
  // tabbing the whole thread. Only the view that owns the selection answers —
  // the mounted one lags it through a switch.
  useHotkeyAction(
    "focus-comment",
    () => composerRef.current?.focus(),
    threadActive,
  );

  const detailPane = resolveDetailPane({
    pending: details.isPending,
    error: details.isError,
    hasData: d !== undefined,
    paused: details.isPaused,
    fetching: details.isFetching,
  });
  // Retry resets the read to pending: the skeleton, or after an in-view switch
  // the previous discussion as placeholder. Every arm's root is the same host
  // div, so React keeps that node through the swap and focus lands there.
  const { hostRef, retryRef } = useRetryFocusRescue(
    detailPane === "error" && details.isError,
  );
  // Degraded content is the same arm, so a failed or recovered refresh never
  // moves focus.
  const arm = detailPane === "content-degraded" ? "content" : detailPane;
  const replyOwnSend =
    replySending !== null &&
    replySending.identity === discussionIdentity &&
    replySending.targetId === reply.value.targetId;
  const replyShown =
    arm === "content" &&
    reply.value.targetId !== null &&
    (d?.comments.some((c) => c.id === reply.value.targetId) ?? false);
  // The comment a Reply press on another comment moves the box to, read when
  // the close lands; every `requestClose` call sets it first.
  const retargetRef = useRef<string | null>(null);
  const replyGuard = useDiscardGuard({
    open: replyShown,
    isDirty: () => reply.value.body.trim() !== "",
    prompt: { kind: "comment" },
    onOpenChange: (next) => {
      if (next) return;
      const to = retargetRef.current;
      retargetRef.current = null;
      reply.set(to === null ? EMPTY_REPLY : { targetId: to, body: "" });
    },
  });
  // A reply box that closes under focus hands it to its comment's Reply toggle,
  // which stays mounted. The box records that it held focus in its own ref
  // cleanup, which runs before its removal.
  const replyToggles = useRef(new Map<string, HTMLElement>());
  const replyBoxHeldFocus = useRef(false);
  const replyBoxRef = useCallback(
    (node: HTMLDivElement | null) => () => {
      if (node?.contains(document.activeElement))
        replyBoxHeldFocus.current = true;
    },
    [],
  );
  const replyTarget = reply.value.targetId;
  const lastReplyTarget = useRef(replyTarget);
  useLayoutEffect(() => {
    const left = lastReplyTarget.current;
    lastReplyTarget.current = replyTarget;
    const held = replyBoxHeldFocus.current;
    replyBoxHeldFocus.current = false;
    if (left !== null && held && focusIsLost())
      replyToggles.current.get(left)?.focus();
  }, [replyTarget]);
  // An arm swap that unmounts the focused node would drop focus to <body>; land
  // it on the host. Change-only, so a mount never takes focus from elsewhere.
  const focusHost = useRef<HTMLDivElement | null>(null);
  const viewFrame = `${arm}:${discussionIdentity}`;
  const lastViewFrame = useRef(viewFrame);
  useLayoutEffect(() => {
    if (lastViewFrame.current === viewFrame) return;
    lastViewFrame.current = viewFrame;
    if (document.activeElement === document.body)
      focusHost.current?.focus({ preventScroll: true });
  }, [viewFrame]);
  // A landing (mount, or an `<Activity>` show, which replays this setup) takes
  // focus that was lost: a reveal leaves it on the hidden tab's control.
  useLayoutEffect(() => {
    if (focusIsLost()) focusHost.current?.focus({ preventScroll: true });
  }, []);
  // The scope hint docks on the composer, so toasts clear its copy button too.
  // Every arm without data returns early below, so data is its mount condition.
  const scopeHintRef = useRef<HTMLDivElement>(null);
  useToastClearance(scopeHintRef, d !== undefined);
  // A newly shown discussion opens the detail column at its header, and focus
  // the keyed thread's remount dropped lands on the host. Keyed on the
  // discussion painted, which a placeholder holds at the previous one until the
  // next one's details land, after the selection's frame landing already ran.
  // Change-only, so a mount or an `<Activity>` show (which replays this setup)
  // keeps its place.
  const detailColumnRef = useRef<HTMLDivElement>(null);
  const shownIdentity = `${repoPath}#${d?.number ?? number}`;
  const lastColumnIdentity = useRef(shownIdentity);
  useLayoutEffect(() => {
    if (lastColumnIdentity.current === shownIdentity) return;
    lastColumnIdentity.current = shownIdentity;
    resetDetailColumn(detailColumnRef.current);
    if (focusIsLost()) focusHost.current?.focus({ preventScroll: true });
  }, [shownIdentity]);
  const shell = (content: ReactNode) => (
    <div
      ref={(node) => {
        hostRef(node);
        focusHost.current = node;
        find.paneRef(node);
      }}
      tabIndex={-1}
      data-focus-rescue=""
      className="flex h-full flex-col outline-none"
      onKeyDown={find.onPaneKeyDown}
    >
      {content}
    </div>
  );

  if (detailPane === "skeleton") {
    return shell(
      <div className="space-y-3 p-4">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-32 w-full" />
      </div>,
    );
  }
  if (detailPane === "offline") {
    return shell(
      <DiffPlaceholder message={offlinePendingMessage("this discussion")} />,
    );
  }
  if (detailPane === "error" || !d) {
    // Discussions are GitHub-only, so the headline names the host outright; the
    // summary beneath carries the reason.
    const errorSummary = details.error
      ? presentError(details.error).summary
      : null;
    return shell(
      <DiffPlaceholder
        message={
          details.isError
            ? "Couldn't load this discussion from GitHub."
            : "Could not load this discussion"
        }
        action={
          details.isError ? (
            <div className="flex flex-col items-center gap-2">
              {errorSummary ? (
                <p className="max-w-md text-center text-xs">{errorSummary}</p>
              ) : null}
              <Button
                ref={retryRef}
                variant="outline"
                size="sm"
                className="cursor-pointer"
                onClick={() => details.refetch()}
              >
                Retry
              </Button>
            </div>
          ) : undefined
        }
      />,
    );
  }

  // Placeholder details are the previous discussion's, and every write on this
  // surface addresses `d.id` — so all of them hold until the rendered discussion
  // is the selected one, or they land on the discussion the viewer just left.
  const detailsStale = details.isPlaceholderData;
  // Matches the wording the PR and issue views use for the same wait.
  const staleReason = detailsStale ? "Loading this discussion…" : undefined;
  const reactionsWait = reactionsWaitReason(reactions);
  // A disabled menu item drops pointer events, so its reason rides the label.
  const staleSuffix = staleReason ? ` — ${staleReason}` : "";
  const detailFailed = refreshFailed(details);
  const detailNotice = detailNoticeMessage({
    noun: "discussion",
    isError: detailFailed,
    stale: detailsStale,
  });
  // The rendered discussion's own writes: another discussion's never hold this one.
  const commenting = pendingDiscussionWrite(
    discussionWrites,
    "add-comment",
    (v) => v.discussionId === d.id,
  );
  const answering = pendingDiscussionWrite(
    discussionWrites,
    "mark-answer",
    (v) => v.discussionId === d.id,
  );
  const deletingComment = pendingDiscussionWrite(
    discussionWrites,
    "delete-comment",
    (v) => v.discussionId === d.id,
  );
  const closing = pendingDiscussionWrite(
    discussionWrites,
    "close",
    (v) => v.discussionId === d.id,
  );
  const reopening = pendingDiscussionWrite(
    discussionWrites,
    "reopen",
    (v) => v === d.id,
  );
  const deleting = pendingDiscussionWrite(
    discussionWrites,
    "delete",
    (v) => v === d.id,
  );
  const busy =
    commenting !== undefined ||
    answering !== undefined ||
    deletingComment !== undefined ||
    detailsStale;
  // Which term of `busy` a control disabled on it names, ranked: the switch window
  // outranks a write the viewer started, being the hold they can't have caused.
  // A write pressed offline is parked, not running, until the connection returns.
  // The delete's arm is also the Delete comment dialog's own reason.
  const deleteCommentReason = pendingWriteReason(
    deletingComment?.paused ?? false,
    COMMENT_DELETE_PENDING_REASON,
  );
  const busyReason = (() => {
    switch (true) {
      case detailsStale:
        return staleReason;
      case commenting !== undefined:
        return pendingWriteReason(
          commenting.paused,
          COMMENT_POST_PENDING_REASON,
        );
      case answering !== undefined:
        return pendingWriteReason(answering.paused, "Updating the answer…");
      case deletingComment !== undefined:
        return deleteCommentReason;
      default:
        return undefined;
    }
  })();
  // The reply box's own post holds its Cancel and every Reply toggle from the
  // press, so no close of it can be asked while it posts.
  const replyPostReason = pendingWriteReason(
    commenting?.paused ?? false,
    COMMENT_POST_PENDING_REASON,
  );
  const upvoteHeld = upvotePending.pending || detailsStale;
  // Ranked like `busyReason`: the switch window outranks the write the viewer
  // started, being the hold they can't have caused themselves.
  const upvoteReason = (() => {
    switch (true) {
      case detailsStale:
        return staleReason;
      case upvotePending.pending:
        return pendingWriteReason(
          upvotePending.paused,
          "Recording your upvote…",
        );
      default:
        return undefined;
    }
  })();
  // A typed draft rides Close/Reopen rather than being discarded by them.
  const draftRidesStateChange = !!compose.value.trim();
  // Both live on menu items, which drop pointer events when disabled and have no
  // room for a title, so the draft promise rides the label like the reasons
  // above — but a hold outranks it: a held item posts nothing.
  const draftSuffix =
    staleSuffix || (draftRidesStateChange ? " — posts your draft" : "");
  // A state change still in flight names itself next, below the switch window.
  const reopenSuffix =
    staleSuffix ||
    (reopening
      ? ` — ${pendingItemReason(reopening.paused, "reopening…")}`
      : "") ||
    draftSuffix;
  // Close also holds offline, which outranks the draft promise the same way.
  const closeSuffix =
    staleSuffix ||
    (closing ? ` — ${pendingItemReason(closing.paused, "closing…")}` : "") ||
    (offlineHold ? ` — ${OFFLINE_ITEM_REASON}` : "") ||
    draftSuffix;
  // Lock and unlock hold rather than park, like close: a parked one would change
  // the discussion whenever the connection returns. Only this discussion's own
  // writes hold it.
  const locking = pendingWriteMatching<DiscussionWriteVars["lock"]>(
    discussionWrites,
    "lock",
    (v) => v.discussionId === d.id,
  );
  const unlocking = pendingWriteMatching<DiscussionWriteVars["unlock"]>(
    discussionWrites,
    "unlock",
    (v) => v === d.id,
  );
  const lockPending = locking !== undefined || unlocking !== undefined;
  const lockHeld = (() => {
    switch (true) {
      case locking !== undefined:
        return pendingItemReason(locking.paused, "locking…");
      case unlocking !== undefined:
        return pendingItemReason(unlocking.paused, "unlocking…");
      case !!offlineHold:
        return OFFLINE_ITEM_REASON;
      default:
        return undefined;
    }
  })();
  const lockBlocked = detailsStale || lockHeld !== undefined;
  const lockSuffix = staleSuffix || (lockHeld ? ` — ${lockHeld}` : "");

  // Every write below awaits `mutateAsync` (or detaches with a `.catch`):
  // react-query drops per-call callbacks once the observer loses its listeners,
  // so a tab hide or unmount mid-flight would land the mutation and silently
  // lose the toast, draft clear, or close.
  async function submitComment() {
    if (!d || detailsStale || !compose.value.trim()) return;
    const submittedFor = discussionIdentity;
    try {
      await addComment.mutateAsync({
        discussionId: d.id,
        body: compose.value.trim(),
      });
    } catch (e) {
      onError(e);
      return;
    }
    compose.clearFor(submittedFor);
  }

  async function submitReply(commentId: string) {
    if (!d || detailsStale || !reply.value.body.trim()) return;
    const submittedFor = discussionIdentity;
    // The ref, not the state: a second press in the same tick runs before the
    // render that would show the token.
    const inFlight = replySendingRef.current;
    if (
      inFlight !== null &&
      inFlight.identity === submittedFor &&
      inFlight.targetId === commentId
    )
      return;
    const sending = { identity: submittedFor, targetId: commentId };
    replySendingRef.current = sending;
    setReplySending(sending);
    try {
      await addComment.mutateAsync({
        discussionId: d.id,
        body: reply.value.body.trim(),
        replyToId: commentId,
      });
    } catch (e) {
      onError(e);
      return;
    } finally {
      if (replySendingRef.current === sending) replySendingRef.current = null;
      setReplySending((cur) => (cur === sending ? null : cur));
    }
    reply.clearFor(submittedFor);
  }

  // Deferred into the handler: calling makeQuoteReply(ref) during render made the
  // React Compiler bail out of this whole component (refs-in-render rule).
  const quoteReply = (body: string) => {
    // Every quotable body — the discussion's and each rendered comment's — belongs
    // to the discussion on screen, which mid-switch is the previous one, while the
    // draft it would land in is keyed to the new one.
    if (detailsStale) return;
    makeQuoteReply({ composerRef, setBody: compose.set })(body);
  };

  // Every comment id below comes off the rendered discussion, which mid-switch is
  // the previous one — so each write would land on the discussion the viewer just
  // left. The affordances withhold or disable too; these arms back them up.
  // Resolves whether the edit saved: Thread keeps its editor open on `false`.
  async function saveCommentEdit(
    commentId: string,
    body: string,
  ): Promise<boolean> {
    if (detailsStale) return false;
    try {
      await updateComment.mutateAsync({ commentId, body });
    } catch (e) {
      onError(e);
      return false;
    }
    toast.success("Comment updated");
    return true;
  }

  async function hideComment(commentId: string, classifier: MinimizeReason) {
    if (detailsStale) return;
    try {
      await minimizeComment.mutateAsync({ commentId, classifier });
    } catch (e) {
      onError(e);
      return;
    }
    toast.success("Comment hidden");
  }

  async function unhideComment(commentId: string) {
    if (detailsStale) return;
    try {
      await unminimizeComment.mutateAsync(commentId);
    } catch (e) {
      onError(e);
      return;
    }
    toast.success("Comment shown");
  }

  async function toggleAnswer(commentId: string, isAnswer: boolean) {
    if (!d || detailsStale) return;
    try {
      await markAnswer.mutateAsync({
        discussionId: d.id,
        commentId,
        answer: !isAnswer,
      });
    } catch (e) {
      onError(e);
      return;
    }
    toast.success(isAnswer ? "Answer unmarked" : "Marked as answer");
  }

  // Both subjects come off the rendered discussion while the optimistic patch
  // writes the SELECTED one's cache entry, so both hold through a switch, and a
  // reaction until the reactions load. The controls disable too; these arms are the
  // belt-and-braces behind them.
  function toggleUpvote(subjectId: string, upvoted: boolean) {
    if (detailsStale) return;
    void toggleUpvoteMutation
      .mutateAsync({ number, subjectId, up: !upvoted })
      .catch(onError);
  }

  function toggleReaction(subjectId: string, content: string, active: boolean) {
    if (detailsStale || reactions.data === undefined) return;
    void toggleReactionMutation
      .mutateAsync({
        reactionsKey: repoKeys.reactions(repoPath, ["discussion", number]),
        // GitHub-only surface: the forge keys on node ids and ignores the number.
        number: 0,
        bodyId: details.data?.id ?? "",
        subjectId,
        content,
        active,
      })
      .catch(onError);
  }

  function referenceInNewIssue() {
    // The draft is seeded entirely from the rendered discussion, which mid-switch
    // is the previous one — the new issue would open against it.
    if (!d || detailsStale) return;
    setPendingIssueDraft({
      title: d.title,
      body: `Referenced from discussion [#${d.number}](${d.url}).`,
    });
    setRepoTab("issues");
  }

  // Each of these addresses the rendered discussion's id while the menu belongs to
  // the selected one; the items disable too, and these arms back them up.
  async function doLock(reason: DiscussionLockReason | null) {
    if (!d || detailsStale || lockPending || refuseWhileOffline()) return;
    try {
      await lockDiscussion.mutateAsync({ discussionId: d.id, reason });
    } catch (e) {
      onError(e);
      return;
    }
    toast.success("Conversation locked");
  }

  async function doUnlock() {
    if (!d || detailsStale || lockPending || refuseWhileOffline()) return;
    try {
      await unlockDiscussion.mutateAsync(d.id);
    } catch (e) {
      onError(e);
      return;
    }
    toast.success("Conversation unlocked");
  }

  /** Posts the riding draft ahead of a state change. False means the comment
   *  failed and the state change is abandoned: the draft stays put for a retry,
   *  so a lost note can never be the price of a failed close. */
  async function postRidingDraft(discussionId: string): Promise<boolean> {
    if (!draftRidesStateChange) return true;
    const submittedFor = discussionIdentity;
    try {
      await addComment.mutateAsync({
        discussionId,
        body: compose.value.trim(),
      });
      // Only a landed comment clears the draft.
      compose.clearFor(submittedFor);
      return true;
    } catch (e) {
      onError(e);
      return false;
    }
  }

  async function doClose(reason: DiscussionCloseReason) {
    // Unlike the button surfaces, a menu item can be reached again during the
    // comment round trip (the menu closes on click, but reopens) — so the
    // in-flight post is the re-entry guard the item's own `disabled` can't be.
    if (!d || detailsStale || commenting) return;
    // Captured before the await: posting clears the draft, and the error arm
    // below has to know a comment already went out.
    const withComment = draftRidesStateChange;
    // The post and the close both start after awaits, so each re-checks that
    // this repo is still the open one.
    const closeIn = repoPath;
    // Ahead of the riding draft: a cancelled confirm must leave the comment
    // unposted.
    const ok = await useConfirm.getState().ask({
      title: `Close discussion #${d.number}?`,
      body: `Everyone watching is notified and the discussion leaves the open list. Reopening puts it back, but the notification can't be unsent.${
        withComment ? " Your draft posts as a comment first." : ""
      }`,
      confirmLabel: withComment ? "Close with comment" : "Close discussion",
      holdOffline: true,
    });
    // Ahead of the riding draft too: a close refused offline posts nothing.
    if (!ok || refuseWhileOffline()) return;
    if (
      refuseIfSwitched(
        closeIn,
        withComment ? "nothing was posted or closed" : "nothing was closed",
      )
    )
      return;
    // Again below the riding post: the connection can drop while it runs, and a
    // comment that went out is named in the refusal.
    if (!(await postRidingDraft(d.id))) return;
    if (refuseWhileOffline(withComment ? RIDING_COMMENT_CLOSE_HELD : undefined))
      return;
    if (
      withComment &&
      refuseIfSwitched(
        closeIn,
        "your comment was posted, but the discussion wasn't closed",
        "before the close started",
      )
    )
      return;
    try {
      await closeDiscussion.mutateAsync({ discussionId: d.id, reason });
    } catch (e) {
      if (withComment)
        toastErrorWithNote(
          e,
          "Your comment was posted, but closing failed — try Close again.",
        );
      else onError(e);
      return;
    }
    toast.success("Discussion closed");
  }

  async function doReopen() {
    if (!d || detailsStale || commenting) return;
    const withComment = draftRidesStateChange;
    // The reopen starts after the riding post's await, so it re-checks that this
    // repo is still the open one.
    const reopenIn = repoPath;
    if (!(await postRidingDraft(d.id))) return;
    if (
      withComment &&
      refuseIfSwitched(
        reopenIn,
        "your comment was posted, but the discussion wasn't reopened",
        "before the reopen started",
      )
    )
      return;
    try {
      await reopenDiscussion.mutateAsync(d.id);
    } catch (e) {
      if (withComment)
        toastErrorWithNote(
          e,
          "Your comment was posted, but reopening failed — try Reopen again.",
        );
      else onError(e);
      return;
    }
    toast.success("Discussion reopened");
  }

  async function doDelete() {
    // A press on a dialog still animating out after a switch to another discussion
    // would delete that one: only an open dialog deletes.
    if (!deletingDiscussion) return;
    if (!d || detailsStale || refuseWhileOffline()) return;
    const startedFor = discussionIdentity;
    const closeIfStillHere = () => {
      if (startedFor === discussionIdentityRef.current)
        setDeletingDiscussion(false);
    };
    try {
      await deleteDiscussion.mutateAsync(d.id);
    } catch (e) {
      onError(e);
      closeIfStillHere();
      return;
    }
    toast.success("Discussion deleted");
    closeIfStillHere();
    // `selectDiscussion` is a global store write that outlives this view, so a
    // delete settling after the viewer moved on (another discussion, another
    // repo) must not clear their live selection.
    const live = useUiStore.getState();
    if (
      live.repoPath === repoPath &&
      live.selectedDiscussion?.number === number
    )
      selectDiscussion(null);
  }

  /** Close-on-error is the dialog's documented contract, so both arms close it —
   *  functionally, since by the settle it may hold another comment. */
  async function doDeleteComment(commentId: string) {
    if (!d) return;
    const closeIfStillOpen = () =>
      setDeletingCommentId((cur) => (cur === commentId ? null : cur));
    try {
      await deleteComment.mutateAsync({ discussionId: d.id, commentId });
    } catch (e) {
      onError(e);
      closeIfStillOpen();
      return;
    }
    toast.success("Comment deleted");
    closeIfStillOpen();
  }

  return shell(
    <>
      <div ref={detailColumnRef} className={DETAIL_SCROLL_CLASS}>
        <DegradedListNotice
          noun="this discussion"
          degraded={detailPane === "content-degraded"}
          message={detailNotice}
          onRetry={detailFailed ? () => details.refetch() : undefined}
          className="shrink-0 border-b px-4 py-1.5"
        />
        <header className="space-y-2 border-b px-4 py-3">
          <div className="flex items-start gap-2">
            <h2 className="text-sm font-medium">
              {d.title}{" "}
              <span className="font-normal text-muted-foreground">
                #{d.number}
              </span>
            </h2>
            <span className="flex-1" />
            <Button
              variant="outline"
              size="xs"
              onClick={() => openExternalUrl(d.url)}
              title="Open this discussion on GitHub"
              className="cursor-pointer"
            >
              <ArrowSquareOutIcon data-icon="inline-start" />
              GitHub
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="xs"
                    aria-label="More actions"
                  />
                }
              >
                <DotsThreeIcon className="size-4" weight="bold" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-52">
                <DropdownMenuItem
                  onClick={() => copyText(d.url, "Link copied")}
                >
                  Copy link
                </DropdownMenuItem>
                {!detailsStale && (
                  <DropdownMenuItem onClick={referenceInNewIssue}>
                    Create issue from discussion
                  </DropdownMenuItem>
                )}
                {/* Pin and transfer aren't in GitHub's public API (GraphQL or
                    CLI) — open the discussion on GitHub where the web UI has them. */}
                <DropdownMenuItem onClick={() => openExternalUrl(d.url)}>
                  <ArrowSquareOutIcon data-icon="inline-start" />
                  Pin on GitHub…
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => openExternalUrl(d.url)}>
                  <ArrowSquareOutIcon data-icon="inline-start" />
                  Transfer on GitHub…
                </DropdownMenuItem>
                {d.closed ? (
                  <DropdownMenuItem
                    className={MENU_HELD_ROW_CLASS}
                    disabled={reopening !== undefined || detailsStale}
                    onClick={() => void doReopen()}
                  >
                    Reopen discussion{reopenSuffix}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuSub>
                    {/* The vendored sub-trigger carries no disabled styling of its
                        own (unlike menu items), so the dim rides a call-site class. */}
                    <DropdownMenuSubTrigger
                      disabled={
                        closing !== undefined || detailsStale || !!offlineHold
                      }
                      className={cn(
                        MENU_HELD_ROW_CLASS,
                        "data-disabled:opacity-50",
                      )}
                    >
                      Close discussion…{closeSuffix}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      {CLOSE_REASONS.map(([label, reason]) => (
                        <DropdownMenuItem
                          key={reason}
                          className={MENU_HELD_ROW_CLASS}
                          disabled={
                            closing !== undefined ||
                            detailsStale ||
                            !!offlineHold
                          }
                          onClick={() => void doClose(reason)}
                        >
                          {label}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                {d.locked ? (
                  <DropdownMenuItem
                    className={MENU_HELD_ROW_CLASS}
                    disabled={lockBlocked}
                    onClick={() => void doUnlock()}
                  >
                    Unlock conversation{lockSuffix}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger
                      disabled={lockBlocked}
                      className="data-disabled:opacity-50"
                    >
                      Lock conversation…{lockSuffix}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      {LOCK_REASONS.map(([label, reason]) => (
                        <DropdownMenuItem
                          key={reason ?? "none"}
                          className={MENU_HELD_ROW_CLASS}
                          disabled={lockBlocked}
                          onClick={() => void doLock(reason)}
                        >
                          {label}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                <DropdownMenuItem
                  variant="destructive"
                  disabled={detailsStale}
                  onClick={() => setDeletingDiscussion(true)}
                >
                  Delete discussion{staleSuffix}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="secondary">
              {d.categoryEmoji ? `${d.categoryEmoji} ` : ""}
              {d.categoryName}
            </Badge>
            {d.isAnswered && <Badge variant="default">answered</Badge>}
            {d.locked && (
              <Badge variant="secondary">
                locked
                {d.activeLockReason
                  ? ` · ${d.activeLockReason.toLowerCase().replace(/_/g, "-")}`
                  : ""}
              </Badge>
            )}
            {d.closed && (
              <Badge variant="secondary">
                closed{d.stateReason ? ` · ${d.stateReason.toLowerCase()}` : ""}
              </Badge>
            )}
            <AuthorAvatar login={d.author} />
            <span>{d.author || "unknown"}</span>
            {parseableDate(d.createdAt) && (
              <>
                <span>•</span>
                <span>
                  opened <RelativeTime date={d.createdAt} />
                </span>
              </>
            )}
          </div>
          {/* Keyed on the discussion: the popover seeds a draft on open and commits
              it on close against LIVE props, and this view is never remounted per
              discussion — so without the key a keyboard switch with it open lands
              the old discussion's draft on the new one. The prefix keeps the key
              unique among siblings (duplicates leak the unmounted DOM).
              Discussions are GitHub-only with no fork/upstream lens (repo labels
              are identical either way); "origin" just satisfies the shared hooks. */}
          <LabelsPopover
            key={`labels-${discussionIdentity}`}
            repoPath={repoPath}
            enabled
            number={number}
            target="discussion"
            labelableId={d.id}
            labels={d.labels}
            lens="origin"
            // `labelableId` is the rendered discussion's while the popover is keyed
            // to the selected one, so a toggle mid-switch would label the wrong one.
            disabledReason={staleReason}
          />
        </header>
        <div className={cn("flex flex-col", DETAIL_BODY_MIN_CLASS)}>
          {find.bar}
          {/* Keyed so a newly shown discussion opens at its top. */}
          <ConversationScrollArea
            key={shownIdentity}
            ref={jumpRef}
            className="flex-1"
          >
            <div ref={find.rootRef} className="space-y-4 p-4">
              <div className="group space-y-1">
                <p className="flex items-center gap-2 text-xs">
                  <AuthorAvatar login={d.author} />
                  <span className="font-medium">{d.author || "unknown"}</span>
                  {parseableDate(d.createdAt) && (
                    <span className="text-muted-foreground">
                      opened <RelativeTime date={d.createdAt} />
                    </span>
                  )}
                  <span className="flex-1" />
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Description actions"
                          className="text-muted-foreground hover:text-foreground data-popup-open:text-foreground"
                        />
                      }
                    >
                      <DotsThreeIcon className="size-4" weight="bold" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-44">
                      <DropdownMenuItem
                        onClick={() => copyText(d.url, "Link copied")}
                      >
                        Copy link
                      </DropdownMenuItem>
                      {/* Absent, not disabled, while the body belongs to the previous
                          discussion — the same shape the comment menus take when their
                          `onQuote` is withheld. */}
                      {hasVisibleBody(d.body) && !detailsStale && (
                        <DropdownMenuItem onClick={() => quoteReply(d.body)}>
                          Quote reply
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem
                        onClick={() => copyText(d.body, "Markdown copied")}
                      >
                        Copy markdown
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </p>
                {hasVisibleBody(d.body) ? (
                  <Markdown
                    refs={mentions.refs}
                    hostedImages={hostedImagesFor(
                      mentions.refs?.repoPath,
                      mentions.ghHost,
                    )}
                  >
                    {d.body}
                  </Markdown>
                ) : (
                  <p className="text-xs text-muted-foreground italic">
                    No description provided.
                  </p>
                )}
                {/* The counts are a read and stay; the toggles hold through a
                    switch, each carrying its own reason. */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <UpvoteButton
                    count={d.upvoteCount}
                    active={d.viewerHasUpvoted}
                    disabled={upvoteHeld}
                    reason={upvoteReason}
                    onClick={() => toggleUpvote(d.id, d.viewerHasUpvoted)}
                  />
                  <DescriptionReactions
                    read={reactions}
                    disabled={detailsStale}
                    reason={staleReason}
                    onToggle={(content, active) =>
                      toggleReaction(d.id, content, active)
                    }
                  />
                </div>
              </div>
              {d.comments.map((c) => (
                <div key={c.id} className="space-y-2">
                  <div className="space-y-1">
                    {c.isAnswer && (
                      <p className="flex items-center gap-1 text-[11px] font-medium text-success">
                        <CheckCircleIcon className="size-3.5" weight="fill" />
                        Answer
                      </p>
                    )}
                    <Thread
                      thread={toThread(c)}
                      onQuote={
                        detailsStale ? undefined : () => quoteReply(c.body)
                      }
                      onSaveEdit={
                        c.viewerDidAuthor && !detailsStale
                          ? (body) => saveCommentEdit(c.id, body)
                          : undefined
                      }
                      // The same stale arm that withholds the saver holds an editor
                      // already open, so its Save holds silently.
                      editHeld={detailsStale}
                      onDelete={
                        c.viewerDidAuthor && !detailsStale
                          ? () => setDeletingCommentId(c.id)
                          : undefined
                      }
                      onHide={
                        c.isMinimized
                          ? undefined
                          : (classifier) => void hideComment(c.id, classifier)
                      }
                      onUnhide={
                        c.isMinimized
                          ? () => void unhideComment(c.id)
                          : undefined
                      }
                      // Hide/Unhide stay visible but disabled — the items carry their
                      // own reason, unlike the entries withheld above.
                      disabledReason={staleReason}
                      reactions={reactions.data?.comments[c.id]}
                      onToggleReaction={(content, active) =>
                        toggleReaction(c.id, content, active)
                      }
                      reactionsHeld={detailsStale || reactionsWait !== null}
                      reactionsReason={staleReason ?? reactionsWait}
                      mentions={mentions}
                    />
                  </div>
                  {/* Every control in the row carries its own reason. */}
                  <div className="flex flex-wrap items-center gap-2">
                    <UpvoteButton
                      count={c.upvoteCount}
                      active={c.viewerHasUpvoted}
                      disabled={upvoteHeld}
                      reason={upvoteReason}
                      onClick={() => toggleUpvote(c.id, c.viewerHasUpvoted)}
                    />
                    <DisabledReasonButton
                      ref={(node: HTMLButtonElement | null) => {
                        if (node === null) return;
                        replyToggles.current.set(c.id, node);
                        return () => {
                          replyToggles.current.delete(c.id);
                        };
                      }}
                      size="xs"
                      variant="ghost"
                      disabled={busy || replyOwnSend}
                      reason={busyReason ?? replyPostReason}
                      onKeyDown={ignoreHeldEnter}
                      onClick={() => {
                        if (!replyShown) {
                          reply.set({ targetId: c.id, body: "" });
                          return;
                        }
                        retargetRef.current =
                          reply.value.targetId === c.id ? null : c.id;
                        replyGuard.requestClose();
                      }}
                    >
                      Reply
                    </DisabledReasonButton>
                    {d.isAnswerable && (
                      <DisabledReasonButton
                        size="xs"
                        variant={c.isAnswer ? "secondary" : "outline"}
                        disabled={busy}
                        reason={busyReason}
                        onClick={() => void toggleAnswer(c.id, c.isAnswer)}
                      >
                        <CheckCircleIcon data-icon="inline-start" />
                        {c.isAnswer ? "Unmark answer" : "Mark as answer"}
                      </DisabledReasonButton>
                    )}
                  </div>
                  {(c.replies.length > 0 || reply.value.targetId === c.id) && (
                    <div className="space-y-3 border-l pl-4">
                      {c.replies.map((r) => (
                        <Thread
                          key={r.id}
                          thread={toThread(r)}
                          onQuote={
                            detailsStale ? undefined : () => quoteReply(r.body)
                          }
                          onSaveEdit={
                            r.viewerDidAuthor && !detailsStale
                              ? (body) => saveCommentEdit(r.id, body)
                              : undefined
                          }
                          editHeld={detailsStale}
                          onDelete={
                            r.viewerDidAuthor && !detailsStale
                              ? () => setDeletingCommentId(r.id)
                              : undefined
                          }
                          onHide={
                            r.isMinimized
                              ? undefined
                              : (classifier) =>
                                  void hideComment(r.id, classifier)
                          }
                          onUnhide={
                            r.isMinimized
                              ? () => void unhideComment(r.id)
                              : undefined
                          }
                          disabledReason={staleReason}
                          reactions={reactions.data?.comments[r.id]}
                          onToggleReaction={(content, active) =>
                            toggleReaction(r.id, content, active)
                          }
                          reactionsHeld={detailsStale || reactionsWait !== null}
                          reactionsReason={staleReason ?? reactionsWait}
                          mentions={mentions}
                        />
                      ))}
                      {reply.value.targetId === c.id && (
                        <div ref={replyBoxRef} className="space-y-2">
                          <MarkdownEditor
                            autoFocus
                            aria-label="Write a reply"
                            placeholder="Write a reply…"
                            value={reply.value.body}
                            readOnly={replyOwnSend}
                            onChange={(v) =>
                              reply.set((prev) => ({ ...prev, body: v }))
                            }
                            onKeyDown={(e) => {
                              if (eventToBinding(e) === "mod+enter") {
                                // preventDefault unconditionally: `commit` is bound to
                                // mod+enter and fires inside editable targets, so a chord
                                // this handler declines to submit would otherwise reach
                                // the global action.
                                e.preventDefault();
                                if (reply.value.body.trim() && !busy)
                                  void submitReply(c.id);
                              }
                            }}
                            rows={2}
                            textareaClassName="max-h-32 min-h-12 resize-y"
                            mentions={mentions}
                            hostedImages={hostedImagesFor(
                              mentions.refs?.repoPath,
                              mentions.ghHost,
                            )}
                          />
                          <div className="flex items-center gap-2">
                            <DisabledReasonButton
                              size="xs"
                              variant="outline"
                              disabled={!reply.value.body.trim() || busy}
                              // An empty draft explains itself; only the `busy` hold
                              // needs words.
                              reason={busy ? busyReason : null}
                              onClick={() => void submitReply(c.id)}
                              title={SUBMIT_HINT}
                            >
                              Reply
                            </DisabledReasonButton>
                            <DisabledReasonButton
                              size="xs"
                              variant="ghost"
                              disabled={replyOwnSend}
                              reason={replyPostReason}
                              onClick={() => {
                                retargetRef.current = null;
                                replyGuard.requestClose();
                              }}
                            >
                              Cancel
                            </DisabledReasonButton>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
              {d.comments.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  No comments yet.
                </p>
              )}
            </div>
          </ConversationScrollArea>
        </div>
        {/* empty:hidden: the hint self-gates to null (scopes covered, non-classic
            token, or still loading), and the wrapper must then contribute no
            border or padding of its own. */}
        <div ref={scopeHintRef} className="empty:hidden shrink-0 border-t p-2">
          {/* GitHub's scope error names write:discussion, but `repo` covers
              repository-discussion writes — warn only when neither is present. */}
          <ScopeRefreshHint
            scope="write:discussion"
            action="Writing in discussions"
            coveredBy={["repo"]}
          />
        </div>
        <CommentComposer
          toastClearance
          ref={composerRef}
          value={compose.value}
          onChange={compose.set}
          onSubmit={() => void submitComment()}
          onClear={() => compose.set("")}
          submitLabel="Comment"
          ariaLabel="Add to the discussion"
          placeholder="Add to the discussion…"
          mentions={mentions}
          hostedImages={hostedImagesFor(
            mentions.refs?.repoPath,
            mentions.ghHost,
          )}
          busy={busy}
          reason={busyReason}
        />
      </div>

      <DeleteCommentDialog
        commentId={deletingCommentId}
        onClose={() => setDeletingCommentId(null)}
        pending={deletingComment !== undefined}
        reason={deleteCommentReason}
        onConfirm={(commentId) => void doDeleteComment(commentId)}
      />

      <Dialog open={deletingDiscussion} onOpenChange={setDeletingDiscussion}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this discussion?</DialogTitle>
            <DialogDescription>
              This permanently deletes "{d.title}" and all of its comments on
              GitHub. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDeletingDiscussion(false)}
            >
              Cancel
            </Button>
            <DisabledReasonButton
              variant="destructive"
              disabled={deleting !== undefined || detailsStale || !!offlineHold}
              reason={(() => {
                switch (true) {
                  case deleting !== undefined:
                    return ACT_PENDING_REASON;
                  case staleReason !== undefined:
                    return staleReason;
                  default:
                    return offlineHold;
                }
              })()}
              onClick={() => void doDelete()}
            >
              {deleting !== undefined && <Spinner data-icon="inline-start" />}
              Delete
            </DisabledReasonButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>,
  );
}
