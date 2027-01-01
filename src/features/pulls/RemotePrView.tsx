import {
  ArrowCounterClockwiseIcon,
  ArrowSquareOutIcon,
  CaretDownIcon,
  ChatCircleIcon,
  CheckCircleIcon,
  ClockCountdownIcon,
  DotsThreeIcon,
  GitBranchIcon,
  GitMergeIcon,
  PencilSimpleIcon,
  RobotIcon,
  SparkleIcon,
  WarningIcon,
  XCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  Fragment,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { keepFocusInView, landFocus } from "@/components/confirm-swap-focus";
import { DetailRailFilterStatus } from "@/components/detail-rail";
import { DetailTitleRow } from "@/components/detail-title-row";
import { DiffStat } from "@/components/diff-stat";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { ForgeUserAvatar } from "@/components/forge-user-avatar";
import { SelectControl } from "@/components/form/fields";
import { HeldFrame, heldParentProps } from "@/components/held-frame";
import { ListRowSkeletons } from "@/components/list-row-skeleton";
import { Markdown } from "@/components/markdown/markdown";
import { hostedImagesFor } from "@/components/markdown/markdown-images";
import type { MarkdownEditorHandle } from "@/components/markdown-editor";
import {
  MetaFieldLabel,
  MetaValueCell,
  USER_CHIP_CLASS,
  UserChip,
} from "@/components/meta-field-cells";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
  FILE_FILTER_SURFACES,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import {
  useFileListOrder,
  useFoldHidden,
} from "@/components/use-file-list-tree";
import { CommentComposer } from "@/features/conversations/CommentComposer";
import {
  CommitsList,
  useCommitRowLanding,
} from "@/features/conversations/CommitsList";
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
import {
  EditTitleBodyDialog,
  rereadEditedItem,
  useEditTitleBody,
  useOwnEditSaveRunning,
} from "@/features/conversations/EditTitleBodyDialog";
import { LabelsPopover } from "@/features/conversations/LabelsPopover";
import { ProjectFieldValues } from "@/features/conversations/ProjectFieldValues";
import { ProjectsPopover } from "@/features/conversations/ProjectsPopover";
import { makeQuoteReply } from "@/features/conversations/quoteReply";
import {
  detailNoticeMessage,
  offlinePendingMessage,
  refreshFailed,
  resolveDetailPane,
  unknownListNotice,
  unknownListsNotice,
} from "@/features/conversations/remote-section-state";
import { AuthorAvatar, LabelChip } from "@/features/conversations/Thread";
import { useCancelOnIdentityChange } from "@/features/conversations/useAiStream";
import { useFeedLatch } from "@/features/conversations/useFeedLatch";
import { useMentionCandidates } from "@/features/conversations/useMentionCandidates";
import { useThreadJumpHotkeys } from "@/features/conversations/useThreadJumpHotkeys";
import { useTimelineReferences } from "@/features/conversations/useTimelineReferences";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import type { LineWidget } from "@/features/diff/DiffSurface";
import { useFindScope } from "@/features/find/use-find-scope";
import { AssigneesPopover } from "@/features/issues/IssueMetaPickers";
import { JiraRefRow } from "@/features/issues/JiraRefRow";
import { PROMOTION_BLOCKS_CHECKOUT } from "@/features/repository/checkout-copy";
import {
  sessionSwitchHold,
  useBranchSessions,
} from "@/features/repository/session-branch";
import { reachedForgeReadLimit } from "@/lib/ai/forge-diff-limit";
import {
  aiExcludePatterns,
  filterDiffByAiIgnore,
  unreadableNameCount,
} from "@/lib/ai/ignore";
import {
  failCommentPost,
  landCommentPost,
  REQUEST_CHANGES_IMAGES_REASON,
  referencesStaged,
  updatedToast,
  withFailedReferences,
} from "@/lib/attachments/comment-post";
import {
  ATTACHING_REASON,
  failedAttachmentsOf,
  uploadingReason,
} from "@/lib/attachments/references";
import {
  beginAttachmentPost,
  draftKeyFor,
  endDraftAttachments,
} from "@/lib/attachments/store";
import { useAttachmentSupport } from "@/lib/attachments/use-attachment-support";
import {
  useAttachmentOwner,
  useDraftAttachments,
} from "@/lib/attachments/use-draft-attachments";
import { triggerAutomations } from "@/lib/automations/runner";
import { prOpenEligible } from "@/lib/automations/sync";
import {
  isDeletionBlocked,
  isMergeMethodAllowed,
  isPromotionBranch,
  mergeDeleteStartsTicked,
} from "@/lib/branch-rules/match";
import {
  useEffectiveBranchRules,
  useEffectiveBranchRulesSettling,
} from "@/lib/branch-rules/queries";
import { clipTitleFromText } from "@/lib/clip-title";
import { copyText } from "@/lib/clipboard";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
  resetDetailColumn,
} from "@/lib/detail-column";
import { entityKeyNumber, entityKeyScope } from "@/lib/entity-hold";
import {
  appErrorDetail,
  isPrArchivedRefusal,
  presentError,
} from "@/lib/error-summary";
import { useFocusHandoff } from "@/lib/focus-handoff";
import { focusIsLost } from "@/lib/focus-lost";
import {
  gitFetch,
  type MergeStrategy,
  type MinimizeReason,
  type RemotePrResolveHandle,
} from "@/lib/git/api";
import { displayLogin } from "@/lib/git/bot-login";
import {
  CHECKING_BRANCH_REASON,
  checkoutPlanRead,
  planIsFor,
  suggestionBranchHold,
} from "@/lib/git/checkout-route";
import {
  binaryRowPaths,
  sectionIsBinary,
  splitUnifiedDiff,
} from "@/lib/git/diff-split";
import { forgeFileRows } from "@/lib/git/forge-file-rows";
import { useForgeGhHost } from "@/lib/git/host";
import { normPath } from "@/lib/git/path";
import {
  forgeFeatureReady,
  glMrMergeStateOptions,
  invalidateRepoAfterWrite,
  isPendingFor,
  isStackMergePendingFor,
  isStackWritePendingFor,
  itemFieldValuesOptions,
  itemProjectsOptions,
  mergeMessageDefaultsOptions,
  PIPELINE_IN_FLIGHT,
  type PrWriteKind,
  pendingWriteMatching,
  pendingWriteOfKind,
  prApprovalsOptions,
  prCheckoutPlanOptions,
  prChecksRecheck,
  prDetailsOptions,
  prDiffOptions,
  prDiffText,
  prUpdateBranchKeys,
  recheckRunsAfterPush,
  remoteEpochOf,
  remoteResolveRunNow,
  remoteUnchangedSince,
  repoKeys,
  repoStatusOptions,
  TRIAGE_ACCESS_ITEM_REASON,
  triageAccessReason,
  useAbortRemotePrResolve,
  useApplySuggestion,
  useApprovePr,
  useBranches,
  useCheckoutPr,
  useClosePr,
  useCommentPr,
  useConflictPreview,
  useDefaultBranch,
  useDeletePrComment,
  useDeleteReviewComment,
  useEditPr,
  useEditPrComment,
  useEditReviewComment,
  useFindRemotePrResolve,
  useForgeStatus,
  useGlArmAutoMerge,
  useGlCancelAutoMerge,
  useGlMergingWatch,
  useGlMrMergeState,
  useGlMrTimeStats,
  useMergeMessageDefaults,
  useMergePr,
  useMergeRemotePr,
  useMinimizeComment,
  usePendingPrWrites,
  usePendingRepoWrites,
  usePendingThreadWrites,
  usePrApprovals,
  usePrBaseDivergence,
  usePrCheckoutPlan,
  usePrContentRevs,
  usePrDetails,
  usePrDiff,
  usePrListPage,
  usePrMergeability,
  usePrReactions,
  usePrReviewThreads,
  usePrTasks,
  usePrTimeline,
  usePrUpdateBranch,
  useReopenPr,
  useRepoStatus,
  useRepoWriteAccess,
  useRequestChangesPr,
  useSetPrAssignees,
  useSetPrDraft,
  useSetPrReviewers,
  useStackAdd,
  useStackCreate,
  useStackDissolve,
  useThreadReply,
  useThreadResolve,
  useToggleReaction,
  useUnapprovePr,
  useUnminimizeComment,
  useUnrequestChangesPr,
  writeAccessReason,
} from "@/lib/git/queries";
import { isSessionBranchName } from "@/lib/git/ref-name";
import {
  detectStackOffer,
  isNativeStack,
  offerIdentity,
  STACK_OFFER_PAGE_LIMIT,
} from "@/lib/git/stack-chains";
import {
  type ApprovalState,
  type ForgeProvider,
  type ForgeUserRef,
  listPageRows,
  OPEN_IN_BROWSER,
  PR_ARCHIVED_READONLY_MESSAGE,
  type PrDetails,
  type PrInfo,
  type PrListPage,
  type PrThreadOut,
  prConversationHold,
  prDiffTarget,
  prHeadSha,
  type RemoteLens,
  type RepoStatus,
  savedProvider,
  shownProvider,
  shownProviderLabel,
  UNKNOWN_HOST,
} from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useGenerateChordHint } from "@/lib/hotkeys/useGenerateChord";
import { useJiraLink } from "@/lib/jira/queries";
import {
  ACT_PENDING_REASON,
  COMMENT_DELETE_PENDING_REASON,
  COMMENT_POST_PENDING_REASON,
  pendingWriteReason,
  RIDING_COMMENT_CLOSE_HELD,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { noteWithOrigin, toastErrorFrom } from "@/lib/origin-toast";
import type { PrSection } from "@/lib/pulls/pr-section";
import { PR_NOUN, prStateWord } from "@/lib/pulls/pr-state";
import {
  type ClearReviewDraftsVars,
  LOCAL_REVIEW_WRITES_FAMILY,
  useClearReviewDrafts,
  useReviewDrafts,
} from "@/lib/pulls/review-drafts";
import { remoteStateMatches } from "@/lib/remote-state-filter";
import { useRepoLens } from "@/lib/repo-lens/queries";
import { useAiEnabled, useSettings } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useConflictResolve } from "@/lib/stores/conflict-resolve";
import {
  landedIn,
  originNoteFor,
  refuseIfSwitched,
} from "@/lib/stores/notifications";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { queuedMergeKey, useUiStore } from "@/lib/stores/ui";
import { promotionBlocksCheckout } from "@/lib/stores/worktree-removal";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import { useEntityHold, useRevealGuard } from "@/lib/use-entity-hold";
import { useKeyedEntityState } from "@/lib/use-keyed-entity-state";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useRetained } from "@/lib/use-retained";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { cn } from "@/lib/utils";
import { ChecksRollup } from "./ChecksRollup";
import {
  CONFLICT_BRANCH_CLASS,
  TAKEOVER_BRANCH_CLASS,
} from "./conflict-layout";
import {
  type HeadPendingKind,
  headPendingKind,
  submitReviewHeadHold,
} from "./head-pending";
import { LinkedIssuesField } from "./LinkedIssuesField";
import {
  type DeleteBranchBlock,
  MergePrDialog,
  mergeDialogFinalFocus,
} from "./MergePrDialog";
import {
  MERGE_LABEL,
  MERGE_METHOD_RULE_REASON,
  MERGE_METHOD_SETTINGS_REASON,
  mergeMessageHold,
  mergeMessagePlan,
  mergeMessagesToSend,
  planHeadSha,
  useMergeMessageDraft,
} from "./merge-message";
import { mergeStripArm } from "./merge-strip-arm";
import { PendingReviewBar } from "./PendingReviewBar";
import { PendingReviewStrip } from "./PendingReviewStrip";
import { PrActivityFeed, usePrThreadClaims } from "./PrActivityFeed";
import { PrCommitDetail } from "./PrCommitDetail";
import {
  blockedMergeLine,
  gitlabBlockedLine,
  PR_SWITCH_LOADING_REASON,
  PrMergeabilityBanner,
  type PromotionKind,
} from "./PrMergeabilityBanner";
import { PrReviewPanel } from "./PrReviewPanel";
import { PrTasksChip, PrTasksSection } from "./PrTasksSection";
import {
  CHECKOUT_SPLIT_CLASS,
  checkoutRunningReason,
  checkoutTargetName,
  HeldCheckoutCaret,
  PrWorktreeCheckout,
  type PrWorktreeCheckoutHandle,
} from "./PrWorktreeCheckout";
import { resolvePrForgeInputs } from "./pr-generate-inputs";
import { prSectionAnswered } from "./pr-section-answered";
import {
  MrTimeTracking,
  PrDiffFailedNotice,
  PrFilesPane,
  prFilesEntity,
} from "./RemotePrViewParts";
import {
  DISCARD_RESOLVE_CONFIRM,
  ResolveRemotePrView,
  refuseDiscardWhileRunning,
} from "./ResolveRemotePrView";
import { ReviewComposer } from "./ReviewComposer";
import { ReviewersPopover, userRefHint } from "./ReviewersPopover";
import {
  ReviewThreadsBlock,
  type SuggestionApply,
  ThreadReplyHoldContext,
} from "./ReviewThreads";
import { remoteReviewDiff } from "./review-diff";
import {
  StackOffer,
  type StackOfferHandle,
  StackSection,
  stackMergeDisclosure,
} from "./StackSection";
import { SubmitReviewDialog, useEntityOpenChange } from "./SubmitReviewDialog";
import { useBranchPickerOptions } from "./useBranchPickerOptions";
import {
  unmetRequiredChecks,
  useBranchRequiredChecks,
} from "./useBranchRequiredChecks";
import { useGeneratePrDescription } from "./useGeneratePrDescription";
import {
  type BodyRef,
  composeBodyWithJiraRefs,
  composeBodyWithRefs,
  splitBodyRefBlock,
  useJiraMentionChips,
  useLinkedIssueChips,
} from "./useLinkedIssueChips";
import { usePrCapabilities } from "./usePrCapabilities";

/** The Files tab's one owner of the diff Retry across its two placements (the
 *  tab's own line and the pane's). A Retry that leaves under focus while
 *  another mounts in the same commit hands focus to the new one; one that goes
 *  for good lands focus on the Files host (`useRetryFocusRescue`). The pane's
 *  own Retry above a drawable patch is not one of them: when the last element
 *  focused inside the host has left and focus is lost as one of these mounts,
 *  the new one takes it. A live element, or focus outside the host, keeps it. */
function useDiffRetryOwner(shown: boolean) {
  const rescue = useRetryFocusRescue(shown);
  const node = useRef<HTMLButtonElement | null>(null);
  const handoff = useRef(false);
  const arrived = useRef(false);
  const lastIn = useRef<Element | null>(null);
  const rescueRef = rescue.retryRef;
  const rescueHostRef = rescue.hostRef;
  const hostRef = useCallback(
    (el: HTMLElement | null) => {
      rescueHostRef(el);
      if (el === null) return;
      const onIn = (e: FocusEvent) => {
        lastIn.current = e.target instanceof Element ? e.target : null;
      };
      // Focus moving elsewhere forgets it; a removal (no related target) doesn't.
      const onOut = (e: FocusEvent) => {
        if (e.relatedTarget instanceof Node && !el.contains(e.relatedTarget))
          lastIn.current = null;
      };
      el.addEventListener("focusin", onIn);
      el.addEventListener("focusout", onOut);
      return () => {
        el.removeEventListener("focusin", onIn);
        el.removeEventListener("focusout", onOut);
        lastIn.current = null;
        rescueHostRef(null);
      };
    },
    [rescueHostRef],
  );
  const retryRef = useCallback(
    (el: HTMLButtonElement | null) => {
      const cleanup = rescueRef(el);
      node.current = el;
      if (el !== null) arrived.current = true;
      return () => {
        cleanup();
        handoff.current = el !== null && el.contains(document.activeElement);
        if (node.current === el) node.current = null;
      };
    },
    [rescueRef],
  );
  useLayoutEffect(() => {
    const handed = handoff.current;
    const mounted = arrived.current;
    handoff.current = false;
    arrived.current = false;
    const target = node.current;
    if (target === null) return;
    const left = lastIn.current;
    const lands =
      (handed && document.activeElement === document.body) ||
      (mounted && left !== null && !left.isConnected && focusIsLost());
    if (!lands) return;
    // Both placements sit in the scrolling PR column, so a landing can fall
    // below its fold.
    landFocus(target);
  });
  return { hostRef, retryRef };
}

/** The git remote a lens resolves to, mirroring the backend's own mapping
 *  (github/mod.rs `lens_remote`). Exhaustive on purpose: a widened `RemoteLens`
 *  must fail the build here rather than silently fall back to `origin` and quietly
 *  predict conflicts against the wrong repository. */
function lensRemoteName(lens: RemoteLens): string {
  switch (lens) {
    case "origin":
      return "origin";
    case "upstream":
      return "upstream";
    default: {
      const exhaustive: never = lens;
      return exhaustive;
    }
  }
}

/** Each strategy's server-side repo setting. Bitbucket's fast_forward has no
 *  GitHub server toggle, so it reads `null` (unknown). */
const SERVER_MERGE_FLAG: Record<
  MergeStrategy,
  (pr: PrDetails) => boolean | null
> = {
  merge: (pr) => pr.mergeCommitAllowed,
  squash: (pr) => pr.squashMergeAllowed,
  rebase: (pr) => pr.rebaseMergeAllowed,
  fast_forward: () => null,
};

/** Which merge strategies a provider offers. GitLab has no per-MR rebase-merge
 *  (that's the project's merge_method setting); fast-forward is Bitbucket's. */
const PROVIDER_MERGE_STRATEGIES: Record<
  ForgeProvider,
  readonly MergeStrategy[]
> = {
  github: ["merge", "squash", "rebase"],
  gitlab: ["merge", "squash"],
  bitbucket: ["merge", "squash", "fast_forward"],
};

/** Whether a provider's +/- totals are summed from the file rows, which a partial
 *  files read undercounts, rather than reported for the whole PR (GitHub). */
const TOTALS_FROM_FILES: Record<ForgeProvider, boolean> = {
  github: false,
  gitlab: true,
  bitbucket: true,
};

/** Tab labels for this view's sections, function-valued because three of the four
 *  carry a live count. An unread or possibly partial list has no count to show,
 *  not its length. */
const SECTION_LABEL: Record<PrSection, (pr: PrDetails) => string> = {
  conversation: (pr) =>
    pr.commentsUnknown
      ? "Conversation"
      : `Conversation (${pr.comments.length})`,
  commits: (pr) =>
    pr.commitsUnknown ? "Commits" : `Commits (${pr.commits.length})`,
  files: (pr) => (pr.filesUnknown ? "Files" : `Files (${pr.files.length})`),
  review: () => "Review",
};

/** Whether a GitHub merge method is disabled by the repo's server-side merge
 *  settings. Only an explicit `false` gates — `null`/`undefined` means unknown
 *  (fetch failed, or a non-GitHub provider) and never disables. */
function isServerMergeDisabled(pr: PrDetails, s: MergeStrategy): boolean {
  return SERVER_MERGE_FLAG[s](pr) === false;
}

/** The Merge trigger's and the open dialog's hold while GitLab's head guard is
 *  unknown. */
const MERGE_GUARD_MISSING_REASON =
  "Reload to merge — couldn't load the head commit to guard the merge";

/** The open merge dialog's hold once the request stopped reading OPEN, by its
 *  state; any state not listed is no longer open. */
const MERGE_NOT_OPEN_REASON: Partial<Record<string, (noun: string) => string>> =
  {
    MERGING: (noun) => `This ${noun} is already being merged.`,
  };
const mergeNoLongerOpen = (noun: string) => `This ${noun} is no longer open.`;

/** Own keys only: a forge string such as `toString` falls to the default. */
export function mergeNotOpenReason(state: string, noun: string): string {
  const reason = Object.hasOwn(MERGE_NOT_OPEN_REASON, state)
    ? MERGE_NOT_OPEN_REASON[state]
    : undefined;
  return (reason ?? mergeNoLongerOpen)(noun);
}

/** Defensive fallback for a `busy` hold whose term `composerReason` doesn't
 *  (yet) name — coverage holds today, but this keeps the four sites that
 *  guard against it in step rather than re-typing the sentence. */
const BUSY_HOLD_FALLBACK_REASON = "Another operation is in progress";

/** The PR's row in any cached list page of this repo and lens, for the loading
 *  frame: its title, state, author and branches are what the header's first rows
 *  wrap around. The list key carries the lens at index 3, and a fork numbers
 *  its pull requests independently of its parent. */
function cachedPrRow(
  queryClient: QueryClient,
  repo: string,
  lens: RemoteLens,
  number: number,
): PrInfo | undefined {
  const pages = queryClient.getQueriesData<PrInfo[] | PrListPage>({
    queryKey: repoKeys.prList(repo),
  });
  for (const [key, page] of pages) {
    const rows = listPageRows(page);
    if (key[3] !== lens || !rows) continue;
    const row = rows.find((r) => r.number === number);
    if (row) return row;
  }
  return undefined;
}

/** A meta-grid value cell holding user chips: a `UserChip` is its 24px avatar,
 *  `py-0.5` and a 1px border, taller than the 24px cell an empty field draws.
 *  Bot-only cells (a Copilot reviewer chip) are 24px too, so they run short. */
const USER_FIELD_CELL = "h-[30px]";

/**
 * The view's loading arm, built from the loaded header's own rows so the answer
 * fills the frame instead of pushing it around, at every width:
 * - the title row: the cached row's title beside the real header buttons,
 *   disabled, so it wraps where the loaded one will;
 * - the meta row: state badge, author and branches, laid out the same way;
 * - the meta grid's label/value pairs in its container-query grid, the user
 *   fields at the height of a cell holding user chips;
 * - the real section tabs (disabled), the strip line for an open PR, and the
 *   composer and footer bar the loaded view docks under the feed.
 * With no cached row when the frame began for this selection (an arrival from
 * another tab) the title and meta row are skeletons of a typical width, and an
 * open PR is assumed. The checks rollup, a stack, the stack offer and board
 * field values vary per PR and stay unreserved, as do the diff totals the list
 * row doesn't carry.
 */
function PrLoadingFrame({
  noun,
  title,
  number,
  actions,
  meta,
  userFields,
  tabs,
  strip,
  composer,
  footer,
}: {
  noun: string;
  title?: string;
  number: number;
  actions: ReactNode;
  meta: ReactNode;
  /** One entry per meta field in the loaded grid's order: whether its value cell
   *  holds user chips. */
  userFields: boolean[];
  tabs: ReactNode;
  strip: boolean;
  composer: ReactNode;
  footer: boolean;
}) {
  const column = (
    <>
      <header className="@container/pr-header space-y-2 border-b px-4 py-3">
        {/* A heading holding only the hidden skeleton is announced empty. */}
        <DetailTitleRow
          headingAs={title === undefined ? "div" : "h2"}
          heading={
            title === undefined ? (
              <Skeleton
                aria-hidden
                className="inline-block h-4 w-80 max-w-full align-middle"
              />
            ) : (
              <>
                {title}{" "}
                <span className="font-normal text-muted-foreground">
                  #{number}
                </span>
              </>
            )
          }
        >
          {actions}
        </DetailTitleRow>
        <div
          aria-hidden
          className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
        >
          {meta}
        </div>
        {userFields.length > 0 ? (
          <div
            aria-hidden
            className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 text-xs @3xl/pr-header:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]"
          >
            {/* Index key: a fixed static list that never reorders. */}
            {userFields.map((users, i) => (
              <Fragment key={i}>
                <Skeleton className="h-6 w-20" />
                <Skeleton
                  className={cn(
                    "w-28 max-w-full",
                    users ? USER_FIELD_CELL : "h-6",
                  )}
                />
              </Fragment>
            ))}
          </div>
        ) : null}
        <div className="flex flex-wrap gap-1 pt-1">{tabs}</div>
      </header>
      {strip && (
        <div aria-hidden className="flex border-b px-3 py-1.5">
          <div className="flex h-6 w-full items-center">
            <Skeleton className="h-4 w-1/3" />
          </div>
        </div>
      )}
      <div
        aria-hidden
        className={cn(DETAIL_BODY_MIN_CLASS, "space-y-4 overflow-hidden p-4")}
      >
        <div className="space-y-2 border-b pb-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-2/3" />
        </div>
        <ListRowSkeletons
          rows={3}
          lines={2}
          indent={false}
          name={`this ${noun}`}
        />
      </div>
      {composer}
    </>
  );
  return (
    <>
      <span role="status" className="sr-only">
        {`Loading this ${noun}…`}
      </span>
      {/* The loaded view's column, so the answer fills the frame in place. */}
      <div className={DETAIL_SCROLL_CLASS}>{column}</div>
      {footer && (
        <div
          aria-hidden
          className="flex flex-wrap items-center gap-2 border-t p-3"
        >
          <span className="flex-1" />
          <Skeleton className="h-7 w-16" />
          <Skeleton className="h-7 w-20" />
        </div>
      )}
    </>
  );
}

/** The loaded tab labels' count suffix, reserved invisibly while the counts are
 *  unknown so the tab row wraps where the loaded one will; two digits is the
 *  common case. */
const TAB_COUNT_SLOT: Record<PrSection, boolean> = {
  conversation: true,
  commits: true,
  files: true,
  review: false,
};
const TAB_NAME: Record<PrSection, string> = {
  conversation: "Conversation",
  commits: "Commits",
  files: "Files",
  review: "Review",
};

export type FooterFocusTarget = "close" | "reopen";

/**
 * Hands focus across the docked footer swap a close or reopen causes: the
 * outgoing footer unmounts with the focused button, dropping focus to <body>.
 * Armed by the action (only when focus was inside the outgoing footer) for the
 * PR it was fired on; it lands on the counterpart button when that footer
 * mounts, only while that PR is on screen and focus still sits on <body>.
 * Change-only, so a footer swapped by a refetch with nothing armed moves
 * nothing; a PR change drops the arm unconsumed. Handlers go through `run`;
 * its tests can't see the view's painted-footer gates, refs or closures.
 */
export function useFooterFocusSwap({
  entityKey,
  closeShown,
  reopenShown,
  closeRef,
  reopenRef,
}: {
  entityKey: string;
  /** The open footer (and its Close button) is painted. */
  closeShown: boolean;
  /** The closed footer (and its Reopen button) is painted. */
  reopenShown: boolean;
  closeRef: RefObject<HTMLButtonElement | null>;
  reopenRef: RefObject<HTMLButtonElement | null>;
}) {
  const pendingRef = useRef<{ target: FooterFocusTarget; key: string } | null>(
    null,
  );
  const prevRef = useRef({ closeShown, reopenShown });
  const liveKeyRef = useLatestRef(entityKey);
  useLayoutEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { closeShown, reopenShown };
    const pending = pendingRef.current;
    if (pending === null) return;
    if (pending.key !== entityKey) {
      pendingRef.current = null;
      return;
    }
    const toClose = pending.target === "close";
    const wasShown = toClose ? prev.closeShown : prev.reopenShown;
    const shown = toClose ? closeShown : reopenShown;
    if (wasShown || !shown) return;
    pendingRef.current = null;
    if (document.activeElement !== document.body) return;
    (toClose ? closeRef : reopenRef).current?.focus();
  }, [closeShown, reopenShown, entityKey, closeRef, reopenRef]);
  /** Arms for the PR it addresses. A key that isn't the PR on screen is
   *  refused, so a late arm never replaces the shown PR's arm. */
  function arm(target: FooterFocusTarget, key: string) {
    if (key !== liveKeyRef.current) return;
    pendingRef.current = { target, key };
  }
  /** A failed write leaves the footer, and focus on its button, standing.
   *  Compare-and-clear on the key it armed with: a later PR's arm survives. */
  function disarm(key: string) {
    if (pendingRef.current?.key === key) pendingRef.current = null;
  }
  return {
    arm,
    disarm,
    /** A footer action: ownership is read before any await (a confirm takes
     *  focus), `prepare` false bails unarmed, the arm lands right before
     *  `write`, and a failed write disarms. A throwing `prepare` propagates. */
    async run({
      footer,
      target,
      key,
      prepare,
      write,
      onWriteError,
    }: {
      footer: HTMLElement | null;
      target: FooterFocusTarget;
      key: string;
      prepare: () => Promise<boolean>;
      write: () => Promise<void>;
      onWriteError: (e: unknown) => void;
    }) {
      const ownsFocus = !!footer?.contains(document.activeElement);
      if (!(await prepare())) return;
      // A footer swapped out during `prepare` has nothing left to hand focus
      // from; an arm taken then would land on some later, unrelated swap.
      if (ownsFocus && footer?.isConnected) arm(target, key);
      try {
        await write();
      } catch (e) {
        disarm(key);
        onWriteError(e);
      }
    },
  };
}

/**
 * The archived-PR latch. An archived pull request has no read signal, so a refused
 * write latches the conversation read-only for the PR it was sent on, but only
 * while that PR is still on screen at the refusal: a late one from a PR the user
 * left would replace the shown PR's latch, which the reset then clears. Any other
 * PR on screen clears it (render-time reset), so it never outlives that PR.
 */
export function useArchivedLatch(entityKey: string) {
  const [archivedFor, setArchivedFor] = useState<string | null>(null);
  if (archivedFor !== null && archivedFor !== entityKey) setArchivedFor(null);
  const entityKeyRef = useLatestRef(entityKey);
  return {
    archived: archivedFor === entityKey,
    /** Call from a write's catch with the entity key pinned when it started. */
    latchIfArchived(sentOn: string, error: unknown) {
      if (isPrArchivedRefusal(error) && entityKeyRef.current === sentOn)
        setArchivedFor(sentOn);
    },
  };
}

type ConversationHold = { composer: string | null; reactions: string | null };

/**
 * The conversation hold as the latest render saw it, for a handler to re-read
 * after its awaits. `read` answers only while that render showed the PR the
 * handler was sent on, fresh: a held or placeholder frame's hold is another PR's.
 */
export function useLiveConversationHold(
  entityKey: string,
  stale: boolean,
  hold: ConversationHold,
) {
  const latestRef = useLatestRef({ entityKey, stale, hold });
  return {
    read(sentOn: string): ConversationHold | null {
      const latest = latestRef.current;
      return latest.entityKey === sentOn && !latest.stale ? latest.hold : null;
    },
    /** Whether the latest render still selects the PR the handler was sent on.
     *  The key is repository, lens and number, so a refetch never changes it. */
    isOn(sentOn: string): boolean {
      return latestRef.current.entityKey === sentOn;
    },
  };
}

/** GitHub's refusal of a reaction it won't take. Its generic permission error,
 *  so it never proves the PR archived and never latches. */
export function isPrReactionRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { kind, message } = error as { kind?: unknown; message?: unknown };
  if (kind !== "gh" || typeof message !== "string") return false;
  const detail = appErrorDetail(kind, message);
  return (
    detail.includes(
      "does not have the correct permissions to execute `AddReaction`",
    ) ||
    detail.includes(
      "does not have the correct permissions to execute `RemoveReaction`",
    )
  );
}

export const PR_REACTION_REFUSED_MESSAGE =
  "GitHub refused the reaction. This pull request may be archived, or you may not have permission to react to it.";

/** A Close-with-comment whose conversation went read-only under its confirm.
 *  An archived pull request takes no close either, so only a lock offers the
 *  retry without the comment. */
export function closeWithheldMessage(number: number, reason: string): string {
  if (reason === PR_ARCHIVED_READONLY_MESSAGE)
    return `#${number} wasn't closed. ${reason} Your draft is kept.`;
  return `#${number} wasn't closed. ${reason} Choose Close again to close it without your comment. Your draft is kept.`;
}

/** A change request sent without the draft its held conversation won't take. */
export function requestedWithoutCommentMessage(reason: string): string {
  return `Requested changes without your comment. ${reason} Your draft is kept.`;
}

/** The palette's route to the comment box, offered only where there is a box to
 *  focus and it would take a comment: a resolve takes the whole view over, the
 *  other sub-tabs have no composer, and a held composer is read-only. */
export function useFocusCommentAction(
  focus: () => void,
  {
    threadActive,
    canComment,
    composerHold,
  }: {
    threadActive: boolean;
    canComment: boolean;
    composerHold: string | null;
  },
) {
  useHotkeyAction(
    "focus-comment",
    focus,
    threadActive && canComment && composerHold === null,
  );
}

/** `text` with `lines` appended as a trailing block, joined as the composers do. */
function withRefLines(text: string, lines: string[]): string {
  if (lines.length === 0) return text;
  return [text.trimEnd(), lines.join("\n")].filter(Boolean).join("\n\n");
}

/** The edit path's chip cluster: the native tracker's, a linked Jira
 *  project's, or none. */
type EditCluster = "native" | "jira" | null;

function editClusterOf(
  canLinkIssues: boolean,
  canJiraMention: boolean,
): EditCluster {
  if (canLinkIssues) return "native";
  if (canJiraMention) return "jira";
  return null;
}

/** A stored body's trailing refs (either cluster) as one comparable string. */
function editRefsKey(parts: { refs: BodyRef[]; jiraRefs: string[] }): string {
  return [
    ...parts.refs.map((r) => `${r.keyword} #${r.number}`),
    ...parts.jiraRefs,
  ].join("\n");
}

export function RemotePrView({
  repoPath,
  number,
}: {
  repoPath: string;
  number: number;
}) {
  const queryClient = useQueryClient();
  // The read view is provider-neutral; GitHub-only mutations (full reviews,
  // ready-for-review) route through `gh_*` and gate on `canWrite`
  // ("not a known read-only provider"), NOT `provider === "github"` — so a pending
  // or failed forge-status probe never strips a GitHub PR's write controls.
  const forge = useForgeStatus(repoPath);
  const provider = forge.data?.provider;
  // Copy names the saved provider until the probe answers; gates keep the raw probe.
  const settings = useSettings();
  const shown = shownProvider(
    forge.data,
    savedProvider(settings.data?.recentRepos, repoPath),
  );
  const hostName = shownProviderLabel(shown);
  const remoteLabel = hostName ?? UNKNOWN_HOST;
  const prNoun = PR_NOUN[shown ?? "github"];
  // The single lens-resolution point for this surface: every PR read/write below
  // targets the fork (origin) or its parent (upstream) — "origin" everywhere but a
  // GitHub fork whose lens is set upstream.
  const lens = useRepoLens(repoPath);
  const timelineReferences = useTimelineReferences(repoPath);
  // Which PR is on screen. `repoPath` because a number is only unique within one
  // repo, and the lens because it can flip while this view stays MOUNTED —
  // removing the upstream remote collapses the gate, so the same number becomes a
  // different repo's PR.
  const entityKey = `${repoPath}#${lens}#${number}`;
  // Live identity for mutation continuations: this view swaps PRs without
  // unmounting, so a callback's captured `entityKey` says which PR it was started
  // on and this says which one is on screen now.
  const entityKeyRef = useLatestRef(entityKey);
  // The viewer's push permission on the lens repo — the axis the per-action
  // forge flags don't cover. Only fetched once a provider is known; an
  // unanswered probe leaves every control exactly as it is.
  const writeAccess = useRepoWriteAccess(
    repoPath,
    lens,
    !!forge.data?.provider,
  );
  const writeReason = writeAccessReason(writeAccess.data);
  // Labels, assignees, reviewers, hiding comments and close/reopen are granted
  // at TRIAGE tier, below push — gating them on the write axis would strip a
  // triager's controls.
  const triageReason = triageAccessReason(writeAccess.data);
  const triageBlocked = !!triageReason;
  // Menu items can't show a tooltip once disabled — they carry the compact
  // reason in their label instead.
  const triageItemReason = triageReason ? TRIAGE_ACCESS_ITEM_REASON : undefined;
  // Set while offline. Merge, close, the stack writes, update-branch and the merge
  // dialog's confirm hold on it at the press; comment-class writes are left to
  // park, and their busy reason says so through `pendingWriteReason`.
  const offlineHold = useOfflineHold();
  // Per-action write-capability flags from forge status + provider (gating
  // convention: usePrCapabilities).
  const {
    canWrite,
    canCheckout,
    writeBlocked,
    canComment,
    canChangeState,
    canEdit,
    canApprove,
    canRequestChanges,
    canUnrequestChanges,
    canMerge,
    canAutoMerge,
    canEditLabels,
    canEditAssignees,
    canEditReviewers,
    canToggleDraft,
    canTrackTime,
    canTasks,
    canThreadReply,
    canThreadResolve,
    canReact,
    canEditOwnComments,
    canEditOwnThreadComments,
    canCommentCommits,
    canCreateThread,
    canSubmitReview,
  } = usePrCapabilities(forge.data, provider, writeAccess.data);
  const [section, setSection] = useState<PrSection>("conversation");
  // A section pick is a user action whose state lives here, so it claims the
  // epoch first and a pending continuation yields to it. The automatic
  // corrections below (the pending landing, the fallback) set it silently.
  const pickSection = (next: PrSection) => {
    useUiStore.getState().noteUserInteraction();
    setSection(next);
  };
  // The <Activity> gate every polling read below carries.
  const repoTab = useUiStore((s) => s.repoTab);
  const selectedPr = useUiStore((s) => s.selectedPr);
  // The PR on screen as of the previous render (`hold.shownKey`, recorded below).
  const [lastShown, setLastShown] = useState(entityKey);
  // A navigator that reveals the tab AND moves the PR in one update (openPr from
  // notifications, My work, the Projects board, a markdown ref) leaves `number`
  // behind the reveal. Those frames show the loading frame, never the old PR, and
  // the move shows directly rather than holding a PR the user never saw. Moves
  // made with the tab already showing keep holding.
  // The store's selection under this repo and lens, urgent: `number` is the
  // deferred one, a render behind it.
  const liveKey =
    selectedPr?.kind === "remote"
      ? `${repoPath}#${lens}#${selectedPr.id}`
      : null;
  const reveal = useRevealGuard({
    visible: repoTab === "pulls",
    liveKey,
    viewKey: entityKey,
    shownKey: lastShown,
  });
  // The selected PR's own reads. They answer the hold, and they start loading the
  // moment the selection moves, while the view still paints the PR it holds.
  const targetDetails = usePrDetails(repoPath, number, lens);
  const targetThreads = usePrReviewThreads(repoPath, number, lens);
  const targetTimeline = usePrTimeline(
    repoPath,
    number,
    section === "conversation" && !!provider,
    lens,
  );
  const targetDiff = usePrDiff(
    repoPath,
    number,
    lens,
    targetDetails.data !== undefined && !targetDetails.isPlaceholderData
      ? prDiffTarget(targetDetails.data)
      : undefined,
  );
  const targetReactions = usePrReactions(
    repoPath,
    canReact ? number : null,
    lens,
  );
  const targetTasks = usePrTasks(repoPath, canTasks ? number : null);
  const targetOwnDetails =
    targetDetails.isError ||
    (targetDetails.data !== undefined && !targetDetails.isPlaceholderData);
  // The hold settles on the same rule the section mounts on
  // (`prSectionAnswered`), over the selected PR's reads: the swap brings the
  // section whole, never a skeleton that fills in as a second step.
  const hold = useEntityHold({
    key: entityKey,
    settled:
      targetOwnDetails &&
      prSectionAnswered(section, {
        threads: targetThreads,
        timeline: provider ? targetTimeline : null,
        forgeSettled: !forge.isPending,
        reactions: canReact ? targetReactions : null,
        tasks: canTasks ? targetTasks : null,
        // Details that failed with nothing loaded name no head, so no diff read
        // will run: that failure answers the Files section.
        diff:
          targetDetails.isError && targetDetails.data === undefined
            ? targetDetails
            : targetDiff,
      }),
    // The PR on screen may stand in when it is of the same repo and lens (the
    // key's prefix); the reducer adds that it settled. Never the placeholder: a
    // hover prefetch caches the target's details, which then arrive with none.
    canHold: entityKeyScope(lastShown) === entityKeyScope(entityKey),
    paused: targetDetails.isPaused && !targetOwnDetails,
    active: reveal.active,
  });
  // The PR on screen: the held one while holding, else the selected one. Every
  // per-PR read the view RENDERS keys on it, so nothing of the selected PR paints
  // into the held one; writes keep addressing `number`, and hold through `detailsStale`.
  const shownNumber = entityKeyNumber(hold.shownKey);
  const details = usePrDetails(repoPath, shownNumber, lens);
  // The PR whose details are painted. Offline, `hold.shownKey` moves to the
  // selection while its placeholder still paints the previous PR, so the column
  // reset and the thread key follow this instead (a placeholder never crosses
  // the repo or lens, hence the shown key's scope).
  const paintedKey = `${entityKeyScope(hold.shownKey)}${details.data?.number ?? shownNumber}`;
  // The loaded arm's column opens a newly painted PR at its top, and never resets
  // on a mount, a section switch or an `<Activity>` show (which replays effect
  // setups), hence a ref compare. A child's landing ran first and the reset keeps
  // it in view; this stays above every layout effect here that can scroll the column.
  const columnRef = useRef<HTMLDivElement>(null);
  const columnShownRef = useRef(paintedKey);
  useLayoutEffect(() => {
    if (columnShownRef.current === paintedKey) return;
    columnShownRef.current = paintedKey;
    resetDetailColumn(columnRef.current);
  }, [paintedKey]);
  // The rendered details are another PR's placeholder: the loading and offline
  // arms, never a hold (the held PR's details are its own).
  const detailsPlaceholder = details.isPlaceholderData;
  // Every handler that refuses while the rendered PR isn't the selected one reads
  // this, so each of their entry points can hold too rather than sit enabled and
  // do nothing. Declared up here beside `details` because the gates that need it
  // (the update-branch derivation among them) run well before the strip does.
  const detailsStale = hold.holding || detailsPlaceholder;
  // Read under the head the details name, the one usePrContentRevs reads.
  const prDiff = usePrDiff(
    repoPath,
    shownNumber,
    lens,
    details.data !== undefined && !detailsPlaceholder
      ? prDiffTarget(details.data)
      : undefined,
  );
  // The selected PR's late reads, warmed while the hold keeps the old one on
  // screen so they are cached when it swaps in, rather than filling it in after.
  // Gated as their consumers are, on the selected PR's own state where known.
  // Reactions and tasks are observed above, since the hold waits for them; drafts
  // and GitLab time stats have no shared options factory, so they warm through an
  // observer.
  const targetState = targetDetails.isPlaceholderData
    ? undefined
    : targetDetails.data?.state;
  useEffect(() => {
    if (!hold.holding) return;
    if (targetState === "OPEN" && (canApprove || canRequestChanges))
      void queryClient.prefetchQuery(prApprovalsOptions(repoPath, number));
    if (targetState === "OPEN" && canAutoMerge)
      void queryClient.prefetchQuery(glMrMergeStateOptions(repoPath, number));
    // Only where the held PR's own memberships read worked: without the token
    // scope it fails, and the pickers stay disabled rather than read that error.
    const shownMemberships = itemProjectsOptions(
      repoPath,
      "pr",
      shownNumber,
      lens,
    ).queryKey;
    if (
      canWrite &&
      queryClient.getQueryState(shownMemberships)?.status === "success"
    ) {
      const memberships = itemProjectsOptions(repoPath, "pr", number, lens);
      void queryClient.prefetchQuery(memberships).then(() => {
        const boards = queryClient.getQueryData(memberships.queryKey);
        if ((boards?.items.length ?? 0) > 0)
          void queryClient.prefetchQuery(
            itemFieldValuesOptions(repoPath, "pr", number, lens),
          );
      });
    }
  }, [
    hold.holding,
    queryClient,
    repoPath,
    number,
    shownNumber,
    lens,
    targetState,
    canApprove,
    canRequestChanges,
    canAutoMerge,
    canWrite,
  ]);
  useReviewDrafts(repoPath, lens, number);
  useGlMrTimeStats(repoPath, canTrackTime ? number : null);
  const setAssignees = useSetPrAssignees(repoPath, lens);
  const setReviewers = useSetPrReviewers(repoPath, lens);
  // For the read-only assignee/reviewer chips (closed/merged PRs): GitHub avatars
  // are login-derived, GitLab/Bitbucket carry a real avatarUrl on the ref.
  const ghHost = useForgeGhHost(repoPath);
  const mentions = useMentionCandidates({ repoPath, lens, provider });
  const comment = useCommentPr(repoPath, lens);
  const checkout = useCheckoutPr(repoPath);
  const repoStatus = useRepoStatus(repoPath);
  // Of the painted PR, open or not: a merged one's file menus and Apply go by it too.
  // Who owns origin decides only for upstream's PRs, a lens the forge status has to
  // answer first: named under origin too, its late answer would ask a second time.
  const planTarget =
    details.data !== undefined
      ? {
          number: details.data.number,
          lens,
          headRefName: details.data.headRefName,
          crossRepository: details.data.crossRepository ?? null,
          headRepositoryOwner: details.data.headRepositoryOwner ?? null,
          headRepository: details.data.headRepository ?? null,
          originRepository:
            lens === "origin" ? null : (forge.data?.repo ?? null),
        }
      : null;
  const checkoutPlan = usePrCheckoutPlan(repoPath, planTarget, repoStatus);
  const landing = checkoutPlan.state === "answered" ? checkoutPlan.plan : null;
  const branches = useBranches(repoPath);
  const sessionOf = useBranchSessions();
  const landsOnRow = branches.data?.find((b) => b.name === landing?.landsOn);
  // Holds both halves of Checkout: git would refuse the branch in the session's folder.
  const checkoutSessionHold = landsOnRow
    ? sessionSwitchHold(landsOnRow.name, sessionOf(landsOnRow))
    : null;
  const applySuggestion = useApplySuggestion(repoPath);
  const mergePr = useMergePr(repoPath);
  const closePr = useClosePr(repoPath);
  const reopenPr = useReopenPr(repoPath);
  // Approval + reviewer state drives the approve toggle and Request-changes
  // control (GitLab + Bitbucket); only fetched for a ready repo with an open MR
  // (null disables the read for GitHub / closed MRs).
  const approvals = usePrApprovals(
    repoPath,
    (canApprove || canRequestChanges) && details.data?.state === "OPEN"
      ? shownNumber
      : null,
  );
  const approvePr = useApprovePr(repoPath, lens);
  const unapprovePr = useUnapprovePr(repoPath);
  const requestChangesPr = useRequestChangesPr(repoPath, lens);
  const unrequestChangesPr = useUnrequestChangesPr(repoPath);
  // Auto-merge state (GitLab-only): a null number disables the read (GitHub / closed
  // MRs) and stops its refetchInterval — it polls so the view notices the pipeline
  // completing and the auto-merge firing. The repoTab gate is a backstop (a hidden
  // <Activity> subtree already fetches nothing); staleTime (5s) refetches on return.
  const mergeState = useGlMrMergeState(
    repoPath,
    repoTab === "pulls" && canAutoMerge && details.data?.state === "OPEN"
      ? shownNumber
      : null,
  );
  // A GitLab MR mid-merge (MERGING) watches its own slim merge-state read until the
  // lock ends; a gate of its own, since the auto-merge read above wants OPEN.
  useGlMergingWatch(
    repoPath,
    repoTab === "pulls" &&
      provider === "gitlab" &&
      hold.interactive &&
      !detailsPlaceholder &&
      details.data?.state === "MERGING"
      ? shownNumber
      : null,
  );
  const armAutoMerge = useGlArmAutoMerge(repoPath);
  const cancelAutoMerge = useGlCancelAutoMerge(repoPath);
  const isOpenPr = details.data?.state === "OPEN";
  // Mergeability against the base — the conflict banner's server truth. Same repoTab
  // gate as the auto-merge poll above and for the same reason: it polls (a hidden
  // <Activity> subtree already fetches nothing). Non-open PRs have no answer.
  const mergeability = usePrMergeability(
    repoPath,
    shownNumber,
    lens,
    repoTab === "pulls" && isOpenPr,
  );
  const lensRemote = lensRemoteName(lens);
  const serverState = mergeability.data?.state;
  // A read that never landed — unreachable, not undecided. A settled answer that a later
  // refresh failed on keeps that answer: server truth outranks the local prediction, so
  // a bare `isError` here would paint a stale prediction over a mergeable PR.
  const forgeUnreachable = mergeability.isError && !mergeability.data;
  // The local prediction stands in wherever the forge has no mergeability to give —
  // Bitbucket by design, or a read that never landed (it runs on local refs and never
  // fetches, so it answers with the forge unreachable) — and it NAMES the conflicting
  // files when the forge says "conflicting" but won't say where. Never for a fork head:
  // a same-named branch under our remote would make the prediction lie. The placeholder
  // term is the PR-switch guard — a placeholder serves another PR's refs while this
  // one's mergeability read has none. Hoisted because a DISABLED query keeps serving its
  // last value, so every reader of the prediction has to gate on this too.
  const previewEnabled =
    repoTab === "pulls" &&
    isOpenPr &&
    !detailsPlaceholder &&
    !details.data?.crossRepository &&
    (serverState === "unavailable" ||
      serverState === "conflicting" ||
      forgeUnreachable);
  // Full remote-tracking refs: a short `origin/<x>` resolves to a same-named tag or
  // local branch first.
  const conflictPreview = useConflictPreview(
    repoPath,
    `refs/remotes/${lensRemote}/${details.data?.baseRefName ?? ""}`,
    `refs/remotes/${lensRemote}/${details.data?.headRefName ?? ""}`,
    previewEnabled,
  );
  // An unfinished resolve worktree for this PR (e.g. left by an earlier session).
  // Offered via the banner, never auto-entered — taking the view over unasked would
  // hide the pull request the user came to read.
  const findResolve = useFindRemotePrResolve(
    repoPath,
    shownNumber,
    lens,
    repoTab === "pulls" && isOpenPr,
  );
  // How far the base has moved on — GitHub-only (the command has no forge dispatch
  // and errors elsewhere). Hoisted like `previewEnabled` because a disabled query
  // keeps serving its last value, so every reader has to gate on this too.
  const divergenceEnabled =
    repoTab === "pulls" && provider === "github" && isOpenPr;
  const divergence = usePrBaseDivergence(
    repoPath,
    shownNumber,
    lens,
    divergenceEnabled,
  );
  // The divergence query's own identity axes, so an awaited update-branch answer can
  // tell "still this PR" from "the view moved on".
  const divergenceIdentity = [repoPath, number, lens].join("|");
  const updateBranch = usePrUpdateBranch(repoPath);
  const mergeRemotePr = useMergeRemotePr(repoPath, lens);
  const abortRemotePrResolve = useAbortRemotePrResolve(repoPath);
  // The conflict resolution this view is driving — started here or resumed from the
  // rediscovered worktree. Non-null takes the whole view over. `aiPaths` rides along
  // so the takeover arms its own walk: only the surface that owns a tree starts one
  // for it, which is what keeps a remount from inheriting a stale run.
  const [resolve, setResolve] = useState<
    (RemotePrResolveHandle & { aiPaths?: string[] }) | null
  >(null);
  const editComment = useEditPrComment(repoPath, lens);
  const deleteComment = useDeletePrComment(repoPath, lens);
  const editReviewComment = useEditReviewComment(repoPath, lens);
  const deleteReviewComment = useDeleteReviewComment(repoPath, lens);
  const minimizeComment = useMinimizeComment(repoPath);
  const unminimizeComment = useUnminimizeComment(repoPath);
  const setDraft = useSetPrDraft(repoPath);
  const editPr = useEditPr(repoPath, lens);
  // File:line-anchored review threads, shared by the Conversation block and the
  // Files-tab diff anchors — so the read lives at the top level. It gates on the PR
  // number alone (a flaky status probe mustn't hide threads); the WRITE controls
  // below stay gated on the per-provider Implemented flags.
  const reviewThreads = usePrReviewThreads(repoPath, shownNumber, lens);
  const threadReply = useThreadReply(repoPath);
  const threadResolve = useThreadResolve(repoPath);
  const pendingThreadWrites = usePendingThreadWrites(
    repoPath,
    shownNumber,
    lens,
  );
  // The reactions fetch is gated on `canReact` (see usePrCapabilities) so it never
  // fires for a provider whose reactions aren't wired (Bitbucket).
  const reactions = usePrReactions(
    repoPath,
    canReact ? shownNumber : null,
    lens,
  );
  const toggleReactionMutation = useToggleReaction(repoPath, "mr");
  // The section's own read, observed here only so the feed can land with it.
  const prTasks = usePrTasks(repoPath, canTasks ? shownNumber : null);
  // A review thread the user asked to jump to (timeline "View thread"). Handed to
  // whichever ReviewThreadList owns it; that list reveals the (possibly
  // resolved/collapsed) thread and clears this via onRevealed.
  const [revealThreadId, setRevealThreadId] = useState<string | null>(null);
  // The review card a notification asked to land on. Deliberately its OWN state
  // rather than a read of the store hint: the hint is handed over only once this
  // view's details are real (below), long after the sub-tab hint has settled.
  const [revealReviewId, setRevealReviewId] = useState<string | null>(null);
  // Activity-timeline events (force-pushes, labels, state changes, review requests,
  // approvals) interleaved into the Conversation feed; provider-neutral via the
  // backend's `forge_pr_timeline`. Fetch only while Conversation is showing AND a
  // provider resolved (the section gate is a backstop: a hidden <Activity> subtree
  // already fetches nothing).
  const timeline = usePrTimeline(
    repoPath,
    shownNumber,
    section === "conversation" && !!provider,
    lens,
  );
  // The Conversation feed mounts once the shown PR's reads have answered
  // (`prSectionAnswered`, the hold's rule too): reviews, comments, claimed
  // threads, timeline events, reaction counts and the Bitbucket tasks above them
  // appear together, so no row inserts above another after.
  const feedAnswered = prSectionAnswered("conversation", {
    threads: reviewThreads,
    timeline: provider ? timeline : null,
    forgeSettled: !forge.isPending,
    reactions: canReact ? reactions : null,
    tasks: canTasks ? prTasks : null,
    diff: prDiff,
  });
  const feedReady = useFeedLatch(hold.shownKey, feedAnswered);
  // The header chip's "View" asks for the tasks section, which mounts with the
  // feed: armed per shown PR and consumed once the section is in the DOM. The
  // wait can last seconds, so a press or a fresh non-modifier key after the
  // chip's press retires the jump, unless focus is lost by then.
  const [tasksScrollFor, setTasksScrollFor] = useState<string | null>(null);
  const tasksJump = useFocusHandoff<string>();
  const pendingPrSection = useUiStore((s) => s.pendingPrSection);
  const setPendingPrSection = useUiStore((s) => s.setPendingPrSection);
  const pendingReviewId = useUiStore((s) => s.pendingReviewId);
  const setPendingReviewId = useUiStore((s) => s.setPendingReviewId);
  // A stack member can sit on the list tab that isn't showing, so hops arm the
  // tab align (plain `selectPr` clears it).
  const selectPrWithAlign = useUiStore((s) => s.selectPrWithAlign);
  const markLinkHop = useUiStore((s) => s.markLinkHop);
  // Merge-queue record for THIS pull request. The forge reports the queue once,
  // in the merge outcome, and nothing fetchable carries it afterwards, so the
  // store is the only source and the PR leaving OPEN is the only retraction.
  // Keyed on the same repo+number+LENS identity `divergenceIdentity` uses: the
  // lens flips while this view stays mounted, and origin and upstream can both
  // have a pull request numbered 7.
  const queuedKey = queuedMergeKey(repoPath, shownNumber, lens);
  const mergeQueued = useUiStore((s) => Boolean(s.queuedMerges[queuedKey]));
  const markMergeQueued = useUiStore((s) => s.markMergeQueued);
  const clearMergeQueued = useUiStore((s) => s.clearMergeQueued);
  // Details are authoritative once they land: a merged or closed pull request is
  // out of the queue however it got there. The placeholder gate is what makes the
  // retraction safe — `queuedKey` follows the number and lens while `details` can
  // still serve ANOTHER pull request's placeholder, so switching away to a merged
  // one and back would otherwise read ITS state against THIS key and drop the
  // record for good. Same gate on the chip below, so both read one truth.
  const queuedDetailsReady = !detailsPlaceholder;
  const prState = details.data?.state;
  useEffect(() => {
    if (!queuedDetailsReady) return;
    if (mergeQueued && prState !== undefined && prState !== "OPEN")
      clearMergeQueued(queuedKey);
  }, [queuedDetailsReady, mergeQueued, prState, queuedKey, clearMergeQueued]);
  // Whether this view owns the current selection. Several hint/palette paths
  // gate on it so a still-mounted lagging view (deferredPr) can't answer first.
  const isSelectedPr =
    selectedPr?.kind === "remote" && selectedPr.id === String(number);
  const aiEnabled = useAiEnabled();
  // The sub-tabs the strip renders — every writer of `section` gates on this, so
  // no path can select a tab that isn't there. The AI Review tab needs only the
  // diff (forge-neutral) and a way to post the result as a comment, so it
  // follows canComment, which covers GitLab MRs too (canWrite implies
  // canComment for GitHub).
  const availableSections = useMemo<PrSection[]>(
    () =>
      aiEnabled && canComment
        ? ["conversation", "commits", "files", "review"]
        : ["conversation", "commits", "files"],
    [aiEnabled, canComment],
  );
  // Until the forge probe answers, `canComment` is a provisional verdict: an
  // unresolved provider fails open through canWrite, so the Review tab reads
  // available and then drops once a GitLab/Bitbucket answer lands. Both effects
  // below wait for the real answer rather than act on the guess. Only the forge
  // query counts — `writeAccess` feeds `writeBlocked`, not availability, and it
  // stays pending forever on a repo with no provider (it's a disabled query).
  const capabilitiesSettled = !forge.isPending;
  // A notification's click-through lands here via a pending hint; switch to the
  // hinted sub-tab once if it's available, then clear the hint either way so
  // an unusable hint can't fire against a later PR. (Until capabilities settle
  // the hint is left armed — navigating away in that sub-second window can
  // carry it to the next PR; accepted.)
  useEffect(() => {
    if (!capabilitiesSettled) return;
    if (pendingPrSection !== null && isSelectedPr) {
      if (availableSections.includes(pendingPrSection))
        setSection(pendingPrSection);
      setPendingPrSection(null);
    }
  }, [
    pendingPrSection,
    setPendingPrSection,
    isSelectedPr,
    availableSections,
    capabilitiesSettled,
  ]);
  // Availability can drop away under the selection (Hide AI toggled, a
  // capability lost on refetch), which would leave a blank body under a strip
  // with no pressed tab — fall back to the tab every PR always has. Layout
  // effect: a passive one paints that empty frame before reconciling.
  useLayoutEffect(() => {
    if (!capabilitiesSettled) return;
    if (!availableSections.includes(section)) setSection("conversation");
  }, [availableSections, section, capabilitiesSettled]);
  const rulesConfig = useEffectiveBranchRules(repoPath);
  const rulesSettling = useEffectiveBranchRulesSettling(repoPath);
  const defaultBranch = useDefaultBranch(repoPath);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  // A user file pick, noted first so a pending continuation (a markdown
  // `#N` lookup) strands; the automatic selections stay silent.
  const pickPath = (path: string) => {
    useUiStore.getState().noteUserInteraction();
    setSelectedPath(path);
  };
  // Commits-tab drill-in: the selected commit's oid, or null for the list. Reset
  // when the PR number changes (below, alongside the file-selection reset).
  const [selectedCommitOid, setSelectedCommitOid] = useState<string | null>(
    null,
  );
  // The submit-review dialog's open state (the Review control + palette action).
  const [submitOpen, setSubmitOpen] = useState(false);
  // The dialog's own closes, scoped to the PR it is keyed on (below).
  const submitOpenChange = useEntityOpenChange(entityKey, setSubmitOpen);
  // Pending-review drafts (local-only until submitted); shared by the Files-tab
  // anchors, the PendingReviewBar count, and the ReviewComposer's draft count.
  const drafts = useReviewDrafts(repoPath, lens, shownNumber);
  const clearDrafts = useClearReviewDrafts(repoPath, lens);
  // The shown PR's own draft clear, from the cache: a clear fired on another PR
  // (or from its bar or submit dialog) never holds this one's confirm.
  const localReviewWrites = usePendingRepoWrites(
    LOCAL_REVIEW_WRITES_FAMILY,
    repoPath,
  );
  const clearingDrafts =
    pendingWriteMatching(
      localReviewWrites,
      "clear-drafts",
      (v: ClearReviewDraftsVars) => v.number === shownNumber,
    ) !== undefined;
  // The composer/thread-create side of the forge detection: a strict provider key
  // (default "github" — gh is the authoritative default for an unrecognized host).
  const providerKey: ForgeProvider = provider ?? "github";

  // Palette-only PR actions — mounted here so they live only while a remote PR is
  // open. Every one whose enablement reads `details.data` also gates on
  // `!detailsStale`: during a switch that data is another PR's, so the command
  // would offer (and act on) a PR the user never opened.
  const draftCount = drafts.data?.length ?? 0;
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  // After a failed re-read `draftCount` is a guess: no discard is offered on it, nor does
  // a prompt that names it stay open.
  if (drafts.isError && discardConfirmOpen) setDiscardConfirmOpen(false);
  useHotkeyAction(
    "submit-review",
    () => setSubmitOpen(true),
    isSelectedPr &&
      canSubmitReview &&
      details.data?.state === "OPEN" &&
      !detailsStale,
  );
  // Offline, `draftCount` can be the selected PR's while another is painted.
  useHotkeyAction(
    "discard-pending-review",
    () => setDiscardConfirmOpen(true),
    isSelectedPr && draftCount > 0 && !drafts.isError && !detailsStale,
  );
  // The shared Ready / Convert-to-draft pair: visible when a wired provider
  // (GitLab/Bitbucket) flags `mrDraftToggle`, or on GitHub via `canWrite` (its
  // Ready/Convert routes through `gh pr ready [--undo]`).
  const isGitHubProvider = providerKey === "github";
  const draftPairVisible = canToggleDraft || (isGitHubProvider && canWrite);
  // Every in-flight write to this repo's PRs, one entry per invocation, read from
  // the mutation cache rather than each hook's observer: an observer tracks only its
  // latest call, so a write fired at another PR would release this one's hold.
  const pendingWrites = usePendingPrWrites(repoPath);
  // A write holds only the PR it targets: its number, and its lens where the
  // variables carry one. Most lens-less kinds are GitLab/Bitbucket-only, where the
  // lens is always origin, so the bare number is the whole identity. Matched
  // against the PR on screen, so a held PR keeps showing its own writes.
  const writePending = (kind: PrWriteKind) =>
    isPendingFor(pendingWrites, kind, shownNumber, lens);
  // The same match over the entries parked offline, so `composerReason` reads the
  // cache entry that set the hold — a hook's own observer resets on unmount or a
  // key change and would name a parked write as running.
  const pausedWrites = pendingWrites.filter((w) => w.paused);
  const writePaused = (kind: PrWriteKind) =>
    isPendingFor(pausedWrites, kind, shownNumber, lens);
  // The native stack this PR sits in, parsed once — the number a dissolve writes
  // and a cascading merge names. A native stack's id is a numeric string by
  // contract, so a value that won't parse means the contract broke: null then
  // withdraws Dissolve (and its palette twin) rather than sending the forge a NaN.
  const nativeStackNumber = (() => {
    const info = details.data?.stack;
    if (!isNativeStack(info)) return null;
    const parsed = Number(info?.id);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  })();
  // A GitHub stack merge also lands every open member below the merged one, so a
  // merge fired from any member holds the whole stack — members above it too,
  // which it only holds. A PR whose stack probe failed has no number to match, so a
  // cascade can't hold it. GitLab merges one MR, so its auto-merge never cascades.
  const stackMergePending = isStackMergePendingFor(
    pendingWrites,
    nativeStackNumber,
    lens,
  );
  // Comment variables carry no lens (prs.ts), so a lens flip at the same number
  // holds the other lens's PR until the post settles — accepted, it only holds.
  const commentPending = writePending("comment");
  const mergePending = writePending("merge");
  const closePending = writePending("close");
  const reopenPending = writePending("reopen");
  const approvePending = writePending("approve");
  const unapprovePending = writePending("unapprove");
  const requestChangesPending = writePending("request-changes");
  const unrequestChangesPending = writePending("unrequest-changes");
  const armAutoMergePending = writePending("gl-arm-auto-merge");
  const cancelAutoMergePending = writePending("gl-cancel-auto-merge");
  const setDraftPending = writePending("set-draft");
  const updateBranchPending = writePending("update-branch");
  const resolveMergePending = writePending("resolve-merge");
  const finishResolvePending = writePending("finish-resolve");
  // A stack create or add holds the offer of every PR it names, whichever PR fired it.
  const stackWritePending = isStackWritePendingFor(
    pendingWrites,
    shownNumber,
    lens,
  );
  // Parked only when ALL matching stack writes are: one running means in-flight.
  const stackWritePaused =
    stackWritePending &&
    !isStackWritePendingFor(
      pendingWrites.filter((w) => !w.paused),
      shownNumber,
      lens,
    );
  // Repo-wide by design: checkout writes the working tree, and a discard deletes a
  // resolve worktree whose variables name no PR. Only checkout's own PR spins.
  const runningCheckout = pendingWriteOfKind(pendingWrites, "checkout");
  const checkoutPending = writePending("checkout");
  // Shared by the plain checkout and its worktree flavor: either holds both.
  const checkoutRunning = checkoutRunningReason(
    runningCheckout,
    checkoutPending,
  );
  const abortResolvePending =
    pendingWriteOfKind(pendingWrites, "abort-resolve") !== undefined;
  // Every footer/state control and its palette twin holds while a write to THIS PR
  // runs, or a stack merge cascading through its native stack; any other write
  // holds nothing here. Declared above the palette wiring so both share the exact
  // same gate. A placeholder's details are another PR's and the footer's verbs
  // derive from them, so the same gate holds until it lands. A hold is not in
  // here: the held controls keep their look, and every handler and palette twin
  // refuses on `detailsStale` as well.
  const busy =
    detailsPlaceholder ||
    commentPending ||
    mergePending ||
    stackMergePending ||
    closePending ||
    reopenPending ||
    approvePending ||
    unapprovePending ||
    requestChangesPending ||
    unrequestChangesPending ||
    armAutoMergePending ||
    cancelAutoMergePending ||
    setDraftPending;
  // WHICH draft action exists is picked off `isDraft`, so placeholder details would
  // offer another PR's. Retain the last FRESH value and the PR it belonged to; a
  // mismatch with the shown PR means nothing fresh has landed for it yet, and neither
  // action is offered. Both retained values are primitives — an object would re-set
  // every render. The stale arms feed null so a mount landing mid-switch seeds
  // neither, and the settled identity keys the checks rollup for the same reason.
  // Held details are fresh for the held PR, so a hold keeps its pair and rollup.
  const settledEntityKey = useRetained(
    detailsPlaceholder ? null : hold.shownKey,
    !detailsPlaceholder,
  );
  const retainedIsDraft = useRetained(
    detailsPlaceholder ? null : (details.data?.isDraft ?? null),
    !detailsPlaceholder,
  );
  const shownIsDraft =
    settledEntityKey === hold.shownKey ? retainedIsDraft : null;
  // Awaited, not per-call callbacks: an `<Activity>` hide (or a host unmount) tears
  // this observer's subscription down, and react-query drops per-call callbacks once
  // an observer has no listeners — the toast and the ready-review automation would
  // never run for a write the forge had already taken.
  async function markReadyForReview() {
    if (detailsStale) return;
    try {
      await setDraft.mutateAsync({ number, lens, draft: false });
      toast.success("Marked ready for review");
      void fireReadyReview();
    } catch (e) {
      onError(e);
    }
  }
  async function convertToDraft() {
    if (detailsStale) return;
    try {
      await setDraft.mutateAsync({ number, lens, draft: true });
      toast.success("Converted to draft");
    } catch (e) {
      onError(e);
    }
  }
  // Palette twins of the footer's draft controls — same `setDraft` mutation, same
  // frozen identity, and Ready also fires the ready-review automation. Registration
  // is effect-synced, so an `enabled` term alone still leaves the keypress a frame
  // to land mid-switch; each handler re-checks the identity it is about to write.
  useHotkeyAction(
    "pr-ready-for-review",
    () => {
      if (
        shownIsDraft !== true ||
        details.data?.state !== "OPEN" ||
        detailsStale
      )
        return;
      void markReadyForReview();
    },
    isSelectedPr &&
      draftPairVisible &&
      shownIsDraft === true &&
      details.data?.state === "OPEN" &&
      !busy &&
      !detailsStale,
  );
  useHotkeyAction(
    "pr-convert-to-draft",
    () => {
      if (shownIsDraft !== false || detailsStale) return;
      void convertToDraft();
    },
    isSelectedPr &&
      draftPairVisible &&
      shownIsDraft === false &&
      details.data?.state === "OPEN" &&
      !busy &&
      !detailsStale,
  );

  // Palette twins of the Stack section's arrow keys: step one position up or down
  // the stack. Each action is enabled only when a member actually sits at that
  // position, so it DISABLES at the stack's ends (never wrapping — a stack is a
  // dependency chain) and whenever the member list is missing, rather than
  // offering a command that would silently do nothing.
  function stackNeighbor(delta: 1 | -1) {
    const info = details.data?.stack;
    if (!info) return undefined;
    return (details.data?.stackMembers ?? []).find(
      (m) => m.position === info.position + delta,
    );
  }
  // An in-view hop: the hold's inert frame takes focus off the stack row the user
  // moved to, so the member it named gets its row back once that PR is shown.
  // Only a clicked member is a link hop; the arrow keys and the two stepping
  // actions browse the stack like a list.
  const stackHopRef = useRef<number | null>(null);
  function hopToStackMember(member: number, followed = false) {
    stackHopRef.current = member;
    if (followed) markLinkHop();
    selectPrWithAlign({ kind: "remote", id: String(member) });
  }
  function goToStackNeighbor(delta: 1 | -1) {
    // Re-resolved on activation: `enabled` is a render snapshot, while `run` reads
    // live state through useEffectEvent.
    const target = stackNeighbor(delta);
    if (target) hopToStackMember(target.number);
  }
  useHotkeyAction(
    "pr-stack-next",
    () => goToStackNeighbor(1),
    isSelectedPr && !detailsStale && !!stackNeighbor(1),
  );
  useHotkeyAction(
    "pr-stack-previous",
    () => goToStackNeighbor(-1),
    isSelectedPr && !detailsStale && !!stackNeighbor(-1),
  );

  // Stack writes are GitHub-only, and the chain that would be stacked is read
  // off the OPEN PR list. Keep this gate strict: it's a second list fetch, and
  // an already-stacked PR (or one whose stack probe failed, where a null stack
  // means "unknown") has nothing to offer. A fork PR is refused here, ahead of
  // that fetch and its stacks join; `detectStackOffer` keeps its own row-level
  // fork filter (stack-chains.ts) for the other members of the list. Every term
  // below reads `details`, so the offer waits for the shown PR's own — under a
  // placeholder it would decide eligibility from another one.
  const offerEnabled =
    providerKey === "github" &&
    !detailsPlaceholder &&
    details.data?.state === "OPEN" &&
    canEdit &&
    !details.data?.stack &&
    !(details.data?.stackUnknown ?? false) &&
    !details.data?.crossRepository;
  const offerList = usePrListPage(
    repoPath,
    offerEnabled,
    "open",
    STACK_OFFER_PAGE_LIMIT,
    lens,
  );
  const stackCreate = useStackCreate(repoPath, lens);
  const stackAdd = useStackAdd(repoPath, lens);
  const stackDissolve = useStackDissolve(repoPath, lens);
  // The offer's own expansion lives in the component; the palette twins reach it
  // through this handle so both entry points land on the same Confirm button.
  const offerRef = useRef<StackOfferHandle>(null);
  const openPrs = offerEnabled ? (listPageRows(offerList.data) ?? []) : [];
  const currentRow = openPrs.find((p) => p.number === shownNumber);
  const stackOffer = currentRow ? detectStackOffer(currentRow, openPrs) : null;
  // The offer's members in the same bottom→top order, dropped if a member has
  // somehow left the list between detection and render.
  const offerRows = (stackOffer?.members ?? []).flatMap((n) => {
    const row = openPrs.find((p) => p.number === n);
    return row ? [{ number: row.number, title: row.title }] : [];
  });
  // A fork row is dropped from the chain rather than voiding the list, so it only
  // explains THIS PR's missing offer when it would have been its CHILD. The mirror
  // test (a fork whose head is this PR's base) is not specific: fork PRs are
  // routinely opened from `main`, which is most PRs' base, so it would make the note
  // permanent furniture on ordinary pull requests. The row's own state files it,
  // as in the detector: the open list's membership can lag a merge or close.
  const forkChild =
    currentRow != null &&
    openPrs.some(
      (p) =>
        remoteStateMatches(p.state, "open") &&
        p.crossRepository === true &&
        p.baseRefName === currentRow.headRefName,
    );
  // Why a chain that may well exist still gets no offer. Only the ADVISORY refusals
  // are named — the detector's structural arms (no chain, ambiguity, a stacked
  // neighbor) genuinely mean "nothing to stack", and a note there is noise. Read off
  // `openPrs`, so a disabled offer query can never speak for a PR the suggestion was
  // never attempted on.
  const stackOfferNote = (() => {
    if (stackOffer) return null;
    switch (true) {
      // Ordered as `detectStackOffer` refuses: the two fail-closed list guards
      // first, then the row-level fork exclusion.
      case openPrs.some((p) => p.stackUnknown === true):
        return "Stack suggestions are paused — GitDesktop couldn't read every open pull request's stack state.";
      case openPrs.length >= STACK_OFFER_PAGE_LIMIT:
        return "Stack suggestions are paused — too many open pull requests to scan reliably.";
      case forkChild:
        return "A fork pull request targets this branch, but fork pull requests can't join a stack — their branches live in another repository.";
      default:
        return null;
    }
  })();

  // Write state belongs to ONE offer on ONE PR: this component isn't remounted
  // per PR (RepositoryView renders it without a key), and a list refetch can
  // reshape the chain under the same PR. So a failed write's message lives here,
  // set only while the offer it was fired from is still on screen and cleared the
  // moment the key moves — a render-time adjustment. The hold is unaffected:
  // `stackWritePending` reads the mutation cache, not this state.
  const stackWriteKey = `${entityKey}|${stackOffer ? offerIdentity(stackOffer) : ""}`;
  const stackWriteKeyRef = useLatestRef(stackWriteKey);
  const [stackWriteError, setStackWriteError] = useState<unknown>(null);
  const [lastStackWriteKey, setLastStackWriteKey] = useState(stackWriteKey);
  if (stackWriteKey !== lastStackWriteKey) {
    setLastStackWriteKey(stackWriteKey);
    setStackWriteError(null);
  }

  async function confirmStackOffer() {
    // `offerEnabled` withholds the offer entirely until details are the selected
    // PR's, so the placeholder arm here is insurance against a looser gate later.
    // Permission holds the offer rather than hiding it, so the refusal lives here.
    if (
      !stackOffer ||
      detailsStale ||
      writeBlocked ||
      stackWritePending ||
      // A stack write rewrites every member's base, so it refuses offline
      // rather than park and land whenever the connection returns.
      refuseWhileOffline()
    )
      return;
    // A failed stack write renders inline beside the offer it was fired from, so
    // these paths deliberately toast nothing — and one landing after the offer
    // moved is dropped rather than painted beside another.
    const startedFor = stackWriteKey;
    const showFailure = (e: unknown) => {
      if (startedFor === stackWriteKeyRef.current) setStackWriteError(e);
    };
    setStackWriteError(null);
    if (stackOffer.kind === "create") {
      try {
        const outcome = await stackCreate.mutateAsync(stackOffer.members);
        toast.success(
          `Stack created — ${outcome.members.length} pull requests`,
        );
      } catch (e) {
        showFailure(e);
      }
      return;
    }
    const { stackNumber } = stackOffer;
    try {
      const outcome = await stackAdd.mutateAsync({
        stackNumber,
        pullRequests: stackOffer.members,
      });
      // The response lists the stack's members AFTER the append, so its length
      // is the new total — not just what this write added.
      toast.success(
        `Added to stack #${stackNumber} — ${outcome.members.length} pull requests`,
      );
    } catch (e) {
      showFailure(e);
    }
  }

  // A failed write's message belongs beside the affordance, not in a toast — so
  // Cancel clears it along with the preview.
  function cancelStackOffer() {
    setStackWriteError(null);
  }

  // Dissolve is offered only for a stack GitDesktop can actually write: a
  // GitHub-native one (a GitLab-inferred chain has no stack to dissolve).
  // Permission only enables: a viewer without push keeps the control, held
  // with `writeReason`, like Merge.
  const canDissolveStack =
    nativeStackNumber !== null && details.data?.state === "OPEN" && canEdit;
  // Read like `busy`'s terms: a dissolve holds only the stack it targets, which all
  // its members share. The variables carry no lens (pr-write.ts), so a lens flip
  // onto an equal stack number holds that one too; accepted, since it only holds.
  const dissolvePending = isPendingFor(
    pendingWrites,
    "stack-dissolve",
    nativeStackNumber,
    lens,
  );

  async function dissolveStack() {
    const info = details.data?.stack;
    // The confirm names this stack's id and size, both read off the rendered PR.
    if (!info || nativeStackNumber === null || detailsStale || writeBlocked)
      return;
    const count = details.data?.stackMembers.length || info.size;
    const ok = await useConfirm.getState().ask({
      title: `Dissolve stack #${info.id}?`,
      body: `Its ${count} pull requests stay open on their branches — they just stop merging together as a stack.`,
      confirmLabel: "Dissolve stack",
      confirmVariant: "destructive",
      holdOffline: true,
    });
    if (!ok || refuseWhileOffline()) return;
    try {
      await stackDissolve.mutateAsync(nativeStackNumber);
      toast.success(`Dissolved stack #${info.id}`);
    } catch (e) {
      onError(e);
    }
  }

  useHotkeyAction(
    "pr-stack-create",
    () => offerRef.current?.expand(),
    isSelectedPr &&
      !detailsStale &&
      !writeBlocked &&
      !offlineHold &&
      stackOffer?.kind === "create",
  );
  useHotkeyAction(
    "pr-stack-add",
    () => offerRef.current?.expand(),
    isSelectedPr &&
      !detailsStale &&
      !writeBlocked &&
      !offlineHold &&
      stackOffer?.kind === "add",
  );
  useHotkeyAction(
    "pr-stack-dissolve",
    () => void dissolveStack(),
    isSelectedPr &&
      !detailsStale &&
      canDissolveStack &&
      !writeBlocked &&
      !dissolvePending &&
      !offlineHold,
  );

  // Server truth first; the local preview only fills the gap where the forge has none.
  // An older cached row without `crossRepository` counts as not-a-fork — the backend's
  // push refuses anything but a fast-forward either way.
  const serverConflicting = serverState === "conflicting";
  // `previewEnabled` multiplies in because react-query keeps serving a disabled query's
  // last value: once a resolve pushes and the server flips off "conflicting", the stale
  // prediction would otherwise keep the banner offering Resolve on a clean PR.
  const predictedConflict =
    previewEnabled && conflictPreview.data?.status === "conflict";
  // Only a positive prediction names files; a clean/unknown/pending one names none, and
  // the banner then shows its sentence alone rather than an empty placeholder.
  const predictedFiles = predictedConflict
    ? (conflictPreview.data?.conflicts ?? [])
    : [];
  const resolveWorktree = resolve ?? findResolve.data ?? null;
  const canResolveConflicts =
    !!isOpenPr &&
    !details.data?.crossRepository &&
    (serverConflicting || predictedConflict);
  // Only a clean prediction is a claim worth making on the unreachable arm; an unknown
  // or still-running one has nothing to say. Gated like every other prediction reader.
  const predictedClean =
    previewEnabled && conflictPreview.data?.status === "clean";
  // GitHub reports a PR the base branch's rules are refusing as MERGEABLE with a
  // BLOCKED merge-state — the merge itself is clean, the rules are the refusal.
  const blockedByRules =
    provider === "github" &&
    serverState === "mergeable" &&
    mergeability.data?.detail === "BLOCKED";
  // GitLab's twin: the merge is clean and `detailed_merge_status` (or the free-form
  // `merge_error` that outranks it) names the rule refusing it. Null whenever the
  // detail names nothing worth a line, which is what keeps the arm off. Bitbucket has
  // no mergeability to interpret and is deliberately absent from both.
  const gitlabBlockedNote =
    provider === "gitlab" && serverState === "mergeable"
      ? gitlabBlockedLine(mergeability.data?.detail ?? "")
      : null;
  const behindBy = divergenceEnabled ? (divergence.data?.behindBy ?? 0) : 0;
  // Same gate as `behindBy` — a disabled divergence query keeps serving its last value,
  // and a latch left armed on one PR must never paint onto the next.
  const updatingBranch = divergenceEnabled && divergence.updating;
  // Only a click arms the word on an update, so a background divergence read can never
  // toast; the identity travels with it because a PR or lens switch retires the answer
  // rather than reporting it against whatever is on screen now.
  const awaitedUpdate = useRef<{ identity: string; base: string } | null>(null);
  const settleUpdate = useEffectEvent(() => {
    const awaited = awaitedUpdate.current;
    if (!awaited) return;
    awaitedUpdate.current = null;
    if (awaited.identity !== divergenceIdentity) return;
    // Past this line the component's repoPath/number/lens ARE the awaited PR's — they
    // are what `divergenceIdentity` is built from, and the guard above just matched it.
    if (behindBy === 0) {
      // The mutation's invalidation ran at 202-accept time, against a head that had not
      // moved yet, so details/commits/files and the checks rollup still hold the
      // pre-update read. Refresh them before the toast claims the update landed. The
      // divergence key stays out: the poll just read it, and that read is what got here.
      void Promise.all(
        prUpdateBranchKeys(repoPath, number, lens).map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
      // A job slower than the accept-time run recheck starts the head's runs after
      // that recheck fired, so the observed move arms it again (one timer per repo).
      recheckRunsAfterPush(
        queryClient,
        repoPath,
        prChecksRecheck(repoPath, lens, number),
      );
      // A long update spends the mergeability ladder against the UNKNOWN that GitHub
      // reports throughout, so the refetch above would land on a gave-up arm. The head
      // just moved: the question is new again, and the ladder has to start over with it.
      mergeability.retry();
      // The remote head moved, so the local repo's tracking refs and ahead/behind
      // counts are stale — the same background catch-up the merge path runs. Not
      // awaited and silent: the update already landed, and a fetch failure toast
      // would misreport it (the header's Fetch stays the manual fallback).
      void gitFetch(repoPath)
        .then(() => invalidateRepoAfterWrite(queryClient, repoPath))
        .catch(() => undefined);
      toast.success(`Branch updated from ${awaited.base}.`);
      return;
    }
    // The ladder conceded with the head still behind: GitHub's job outlived it. Say
    // where things stand rather than claiming either outcome, and DON'T invalidate or
    // restart the mergeability ladder — nothing has been observed to change, the job is
    // still running so six fresh rungs would just exhaust against UNKNOWN again, and the
    // strip's own Retry is the honest affordance. Focus and the stale windows catch the
    // eventual landing.
    toast.info(`GitHub is still updating this branch from ${awaited.base}.`);
  });
  // Runs on mount and on either dep's change, not only the transition out of updating —
  // the ref guard is what makes a run with nothing pending a no-op. Held off while the
  // divergence query is disabled: `updatingBranch` reads false there for reasons that
  // have nothing to do with the job finishing.
  useEffect(() => {
    if (updatingBranch || !divergenceEnabled) return;
    settleUpdate();
  }, [updatingBranch, divergenceEnabled]);
  // Updating the branch pushes the base onto the head, so it takes push permission —
  // and on a fork the contributor's "allow edits by maintainers" too. Only an
  // explicit denial blocks; unknown must never read as one.
  const updateBlockedReason =
    writeReason ??
    (details.data?.crossRepository && details.data.maintainerCanModify === false
      ? "The contributor hasn't allowed edits from maintainers."
      : undefined);

  // A promotion pull request: the head carries work onward (main → staging), so it is
  // permanently behind its base by design and "Update branch" would merge the base
  // back INTO it, inverting the flow. Either the head IS this repository's default
  // branch — a topology probe false-positives on stacked pull requests and
  // `allowUpdateBranch` is absent for non-push viewers, so that name comparison is the
  // whole test — or the repo's rules name it a promotion branch, which covers
  // staging → production and the upstream lens.
  //
  // `crossRepository` guards both arms: `headRefName` is UNQUALIFIED, so a fork's own
  // `main` (or its `staging`) matches by name alone. `lens === "origin"` guards only
  // the default arm, since `useDefaultBranch` reads ORIGIN's default while `details`
  // follows the lens; a configured pattern is the user's assertion about the branch
  // NAMES of this repo's fork family, so it applies on either lens by design.
  // Default wins the tie, and the kind decides only the words the copy uses.
  const promotionKind: PromotionKind = (() => {
    const head = details.data?.headRefName;
    if (!head || details.data?.crossRepository) return null;
    switch (true) {
      case lens === "origin" && head === defaultBranch.data:
        return "default";
      case isPromotionBranch(rulesConfig, head):
        return "configured";
      default:
        return null;
    }
  })();
  const promotionLike = promotionKind !== null;

  // Neither arm can fire until its input lands, so an update started in that window
  // races the demotion and inverts the flow this feature exists to protect. Every
  // entry point holds on both — the banner via `updateBusy`, the hotkey via
  // `canUpdateBranch`, and `runUpdateBranch` itself. The default-branch hold is
  // origin-only, where the comparison could change the answer; elsewhere that arm is
  // false by design. A FAILED read is deliberately not held on either: it falls open,
  // matching LocalPrView's twin, since nothing would arrive to lift the hold.
  const defaultBranchSettling = lens === "origin" && defaultBranch.isPending;

  // The banner's arm and whether its waiting line blames the connection. The
  // ladder and its rung order live in `mergeStripArm`, pinned by its test.
  const { arm: bannerArm, pendingOffline } = mergeStripArm({
    isOpen: isOpenPr,
    offline: offlineHold !== undefined,
    mergeability,
    preview: {
      enabled: previewEnabled,
      isPending: conflictPreview.isPending,
      data: conflictPreview.data,
    },
    resolve: {
      enabled: repoTab === "pulls",
      isPending: findResolve.isPending,
      found: !!findResolve.data,
    },
    updating: updatingBranch,
    blocked: blockedByRules || gitlabBlockedNote !== null,
    divergence: {
      enabled: divergenceEnabled,
      data: divergence.data,
      isFetching: divergence.isFetching,
    },
    behindBy,
  });
  // Both halves below read `details`, which can serve ANOTHER pull request's
  // placeholder — and revisiting a blocked PR serves its cached mergeability
  // synchronously, so the arm can be "blocked" while the base ref and checks belong to
  // the last one. Naming that PR's checks, or reading rules for its base, would both
  // be wrong.
  // `blockedByRules` and not merely the arm: the rules read below is a GitHub command,
  // and the arm now also fires for GitLab, which names its own reason.
  const blockedDetailsReady =
    bannerArm === "blocked" && blockedByRules && !detailsPlaceholder;
  // The base branch's required checks, read only for the arm that names them. The
  // repoTab term is the <Activity> gate every sibling read here carries, a
  // backstop: a hidden subtree already holds no query observers.
  const requiredChecks = useBranchRequiredChecks(
    repoPath,
    details.data?.baseRefName ?? "",
    lens,
    repoTab === "pulls" && blockedDetailsReady,
  );
  // A failed, empty or still-loading rules read leaves this empty and the line
  // stays generic: the banner never waits on the join to say that the merge is
  // blocked, and the names fill in on the same (truncating) line once it lands.
  const blockedRequirements = blockedDetailsReady
    ? unmetRequiredChecks(
        requiredChecks.data?.contexts ?? [],
        details.data?.checks ?? [],
        providerKey,
      )
    : [];
  // Approvals ride the same read; nothing in the PR's checks could name them, so they
  // are reported as a requirement rather than joined into the unmet list.
  const blockedApprovals = blockedDetailsReady
    ? (requiredChecks.data?.requiredApprovingReviewCount ?? null)
    : null;
  // `blocked` outranks `behind` on the ladder, so a PR that is both would otherwise
  // lose every route to the update (button, caret, hotkey, palette) while the rules
  // block it: the strip's sentence changes, the affordance does not. Neither arm
  // needs an `updating` term — both sit below it. The submitting window precedes
  // the latch.
  // `promotionLike` reads placeholder-served `details` while `behindBy` comes from
  // the per-number divergence cache, so a stale render can show the old PR's
  // verdict. Redundant today (every route gates staleness itself) — kept so this
  // named predicate stays self-sufficient for the next consumer.
  const canUpdateBranch =
    (bannerArm === "behind" || (bannerArm === "blocked" && behindBy > 0)) &&
    !detailsStale &&
    !promotionLike &&
    !defaultBranchSettling &&
    !rulesSettling &&
    updateBlockedReason === undefined &&
    !offlineHold &&
    !updateBranchPending;

  /** Enter the isolated-worktree resolution: a merge that pauses there on conflicts,
   *  and just pushes when there are none. `withAi` hands the conflicts the backend
   *  just reported straight to the AI walk, so the takeover opens already working. */
  async function runResolve(withAi: boolean) {
    // A running discard may be deleting the very worktree the backend would hand
    // back, so a resolve waits for it.
    if (detailsStale || resolve || resolveMergePending || abortResolvePending)
      return;
    // Nor may it reopen a worktree this PR's finish is committing in.
    if (
      remoteResolveRunNow(
        queryClient,
        repoPath,
        (v) => v.number === number && v.lens === lens,
      ) !== null
    )
      return;
    // A resolve with no conflicts left pushes straight to the head, so it holds
    // offline with the merge-class writes.
    if (refuseWhileOffline()) return;
    const info = details.data;
    if (!info) return;
    const startedFor = entityKey;
    // Awaited, not per-call callbacks: an `<Activity>` hide mid-merge tears this
    // observer's subscription down, and react-query drops per-call callbacks once an
    // observer has no listeners — the takeover would never open for a worktree the
    // backend had already made, and the push toast would go unsaid.
    try {
      // Always route through the backend, even when `findResolve` reports a worktree:
      // it re-attaches to one for this PR+lens from live porcelain rather than a
      // cached read (and does so before any fetch, so continuing stays fast). A cached
      // handle can be stale — a just-discarded one would mount the takeover on a
      // deleted path.
      const outcome = await mergeRemotePr.mutateAsync({
        number,
        base: info.baseRefName,
        head: info.headRefName,
      });
      if (outcome.status === "pushed") {
        // Deliberately unguarded, and self-contextualizing instead: the push
        // landed on the forge whether or not the user navigated away, and the
        // named PR and repository keep the toast honest from any screen.
        toast.success(
          `No conflicts after all — merged ${info.baseRefName} into #${number}${landedIn(repoPath).away} and pushed`,
        );
        return;
      }
      // Past the pushed arm this continuation can outlive the PR it was started
      // on (the view swaps PRs without unmounting), so nothing below is adopted
      // once the entity moved; the paused worktree stays resumable from the old
      // PR via "Continue resolving".
      if (startedFor !== entityKeyRef.current) return;
      if (outcome.worktreePath && outcome.worktreeId) {
        setResolve({
          worktreePath: outcome.worktreePath,
          worktreeId: outcome.worktreeId,
          aiPaths:
            withAi && outcome.conflicts.length > 0
              ? outcome.conflicts
              : undefined,
        });
        return;
      }
      // "conflicts" with no worktree to open is a broken outcome — say so rather
      // than leaving the user on an unchanged view wondering what happened.
      toast.error("Could not open the conflict resolution worktree");
    } catch (e) {
      toastErrorFrom(repoPath, e);
    }
  }

  /** Leaves the takeover over `worktreePath` only: by the time its finish or discard
   *  settles, the one on screen may be another PR's. */
  const closeResolve = (worktreePath: string) =>
    setResolve((cur) =>
      cur && normPath(cur.worktreePath) === normPath(worktreePath) ? null : cur,
    );

  async function discardResolve() {
    const target = resolve ?? findResolve.data;
    if (!target) return;
    const refuse = () =>
      refuseDiscardWhileRunning(queryClient, repoPath, target.worktreePath);
    if (refuse()) return;
    if (!(await useConfirm.getState().ask(DISCARD_RESOLVE_CONFIRM))) return;
    if (refuse()) return;
    // At the request, so a failed discard still ends its tree's AI run.
    useConflictResolve.getState().retire(target.worktreePath);
    try {
      await abortRemotePrResolve.mutateAsync({
        worktreePath: target.worktreePath,
      });
      closeResolve(target.worktreePath);
      toast.success(`Resolution discarded${landedIn(repoPath).away}`);
    } catch (e) {
      toastErrorFrom(repoPath, e);
    }
  }

  // Also fires on the resume arm — a leftover worktree is resumable even once the
  // server has flipped back to mergeable, and the banner offers it there.
  useHotkeyAction(
    "pr-resolve-conflicts",
    () => void runResolve(false),
    isSelectedPr &&
      !detailsStale &&
      (canResolveConflicts || resolveWorktree !== null) &&
      !resolve &&
      !resolveMergePending &&
      !finishResolvePending &&
      !abortResolvePending &&
      !offlineHold,
  );

  /** Bring the head up to date with its base, on the remote. The rebase variant
   *  rewrites the head's history and force-pushes it — on a fork that branch is the
   *  contributor's — so it asks first. */
  async function runUpdateBranch(rebase: boolean) {
    if (detailsStale) return;
    const base = details.data?.baseRefName;
    if (!base) return;
    // The one refusal rule, shared by the button, the menu item, the palette and
    // any future caller — no UI gate is the only thing between a viewer who may
    // not push (or a second click) and the mutation. It derives from the rendered
    // PR, the previous one during a switch — hence the placeholder refusal above.
    // Per PR: each update is its own forge-side job on its own head branch.
    if (
      updateBlockedReason !== undefined ||
      updateBranchPending ||
      updatingBranch ||
      // A promotion pull request would merge the base back INTO the head. The
      // demotion has to live here too, or it is only as good as the surfaces that
      // happen to read `canUpdateBranch` — and it has to include both windows
      // where the demotion hasn't been decided yet, or a fast hotkey slips
      // through with `promotionLike` still false.
      promotionLike ||
      defaultBranchSettling ||
      rulesSettling
    )
      return;
    if (rebase) {
      const ok = await useConfirm.getState().ask({
        title: `Rebase onto ${base}?`,
        body: "Rebasing rewrites the pull request branch's history and force-pushes it. On a fork pull request, that branch belongs to the contributor.",
        confirmLabel: "Rebase and update",
        holdOffline: true,
      });
      if (!ok) return;
    }
    // A parked update would push onto the head whenever the connection returns.
    // Checked here, below the rebase confirm, for both variants.
    if (refuseWhileOffline()) return;
    try {
      await updateBranch.mutateAsync({ number, rebase, lens });
      // GitHub only ACCEPTED the job here, so the word goes to the poll: the strip
      // holds the updating line and `settleUpdate` speaks once a read has seen the
      // head catch up (or the ladder concede). Arming only follows a ladder that
      // actually took the request — a refused one would leave the ref waiting for a
      // poll that never runs, and fire its toast on some later visit to this PR.
      if (divergence.awaitUpdate())
        awaitedUpdate.current = { identity: divergenceIdentity, base };
    } catch (e) {
      onError(e);
    }
  }

  useHotkeyAction(
    "pr-update-branch",
    () => void runUpdateBranch(false),
    isSelectedPr && !detailsStale && canUpdateBranch,
  );

  // Keyed on the PR on screen, so a hold keeps showing the held PR's draft.
  const compose = useKeyedEntityState(hold.shownKey, "");
  const attachOwner = useAttachmentOwner("pr-comment", true);
  const attachGate = useAttachmentSupport({
    forge: forge.data,
    access: writeAccess.data,
    enabled: canComment,
  });
  // The composer lays its own hold over this one; the draft key carries the
  // shown PR, so a late stage appends to the draft it started for.
  const attachments = useDraftAttachments({
    draftKey: draftKeyFor("pr-comment", hold.shownKey),
    owner: attachOwner,
    gateReason: attachGate,
    holdReason: null,
    writeDraft: (key, update) =>
      compose.setFor(key.slice(key.indexOf("|") + 1), update),
  });
  const { archived, latchIfArchived } = useArchivedLatch(entityKey);
  // Read off the rendered PR's own details only: a placeholder is another PR's.
  // The provider only picks the hold's copy, so it names the shown one.
  const conversationHold = prConversationHold(
    detailsPlaceholder ? undefined : details.data,
    archived,
    shown,
  );
  // Both waits below apply only while the draft would ride: a held conversation's
  // request goes without it.
  // Request changes posts the draft through a command that carries no images.
  const requestHeldForImages = (requested: boolean) =>
    !requested &&
    conversationHold.composer === null &&
    referencesStaged(compose.value, attachments.images);
  // Request changes sends the draft as it stands and then ends it, so it waits
  // for a stage in flight whatever the text holds.
  const requestHeldForAttaching = (requested: boolean) =>
    !requested && conversationHold.composer === null && attachments.attaching;
  // Writes whose body rides a confirm or an await re-read the hold at the send.
  const liveHold = useLiveConversationHold(
    entityKey,
    detailsStale,
    conversationHold,
  );
  // Quote entry points withhold over a placeholder (the quote would be another
  // PR's) and while the composer is read-only (the draft could never post).
  const quoteHeld = detailsPlaceholder || conversationHold.composer !== null;
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(
    null,
  );
  // The review-thread comment pending delete-confirmation — a separate id from
  // the conversation-comment dialog above so the two dialogs never collide.
  const [deletingThreadCommentId, setDeletingThreadCommentId] = useState<
    string | null
  >(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  // The note a queued merge came back with (why it isn't confirmed merged yet),
  // carried on the chip's tooltip. Keyed so it can never paint onto
  // another pull request; the queue record itself lives in the store, which is
  // why the chip survives a switch away and back while this detail doesn't.
  const [queuedWarning, setQueuedWarning] = useState<{
    key: string;
    text: string;
  } | null>(null);
  const [mergeStrategy, setMergeStrategy] = useState<MergeStrategy>("merge");
  const [deleteBranch, setDeleteBranch] = useState(false);
  // Whether the open merge dialog is arming auto-merge (vs merging now) — set by
  // the dropdown item that opened it, read by confirmMerge + the dialog copy.
  const [mergeAuto, setMergeAuto] = useState(false);
  // The dialog's own merge from its press to its settle, keyed per PR: the
  // cache reads above land one notification after the press.
  const [mergeRunFor, setMergeRunFor] = useState<{ key: string } | null>(null);
  // The message rows' defaults, read only while the dialog is open and no merge
  // of it runs, so a merge's own settle never re-reads the PR it merged. Never its
  // isPending/isPaused: this view is reused across PRs (record-scoped pending).
  const mergeDefaults = useMergeMessageDefaults(
    repoPath,
    number,
    mergeStrategy,
    lens,
    mergeOpen &&
      hold.interactive &&
      !(mergeAuto ? armAutoMergePending : mergePending),
  );
  const mergePlan = mergeMessagePlan({
    data: mergeDefaults.data,
    failed: mergeDefaults.error !== null,
    paused: mergeDefaults.fetchStatus === "paused",
    onRetry: () => void mergeDefaults.refetch(),
  });
  const mergeDraft = useMergeMessageDraft(mergePlan);
  // One open request of the dialog. A failure is written only onto the session
  // it started in, and a kept failure reopens with its text (same PR, strategy
  // and auto flag).
  const [mergeSession, setMergeSession] = useState<object | null>(null);
  const mergeSessionRef = useLatestRef(mergeSession);
  const [mergeFailure, setMergeFailure] = useState<{
    session: object;
    text: string;
  } | null>(null);
  // Linked-issue chips on the EDIT path: the chips OWN the trailing ref block, so
  // on save the body is re-composed from the (stripped) text + the chips' refs —
  // never a raw body that would double the refs the chips already carry.
  const canLinkIssues = !!forge.data && forgeFeatureReady(forge.data, "issues");
  // Bitbucket repos have no native tracker, so a LINKED Jira project drives a
  // mention-only cluster on the edit path instead. Mutually exclusive with the
  // native cluster.
  const jiraLink = useJiraLink(repoPath);
  const canJiraMention =
    !canLinkIssues && provider === "bitbucket" && !!jiraLink.data;
  // The edit dialog's base-branch picker (seeded on each open, below). It rides
  // the dialog's local state rather than the shared form, which the issue views
  // reuse and which has no base field.
  const [editBase, setEditBase] = useState("");
  // The base an earlier save of this open dialog already applied (a partial
  // save, or an Err that saved its other changes), so Save again doesn't resend
  // it; null on open.
  const [savedEditBase, setSavedEditBase] = useState<string | null>(null);
  const sentEditBaseRef = useRef<string | undefined>(undefined);
  // The edit draft is keyed on the selected PR, the one the write addresses.
  const editDraftKey = draftKeyFor("pr-edit", entityKey);
  // Per open of the edit dialog: the base and trailing refs it last seeded, the
  // chip cluster it last acted under, and whether the user changed the active
  // cluster since. A resume keeps it.
  const editFollowRef = useRef<{
    draftKey: string;
    base: { seeded: string; seen: string };
    refsKey: string;
    cluster: EditCluster;
    chipsTouched: boolean;
  } | null>(null);
  const activeCluster = editClusterOf(canLinkIssues, canJiraMention);
  // The committed render's cluster, for handlers that outlive their render (a
  // generation's chunks); written in an effect so a discarded render never lands.
  const liveClusterRef = useRef(activeCluster);
  useLayoutEffect(() => {
    liveClusterRef.current = activeCluster;
  }, [activeCluster]);
  // The last cluster this open dialog seeded or took the block over under, for
  // the draft key it was set under. While no cluster is active the block stays
  // in its chips, so a cluster going away mid-edit neither drops a reference
  // line nor puts one back in the text. State, since `fresh` reads it in render.
  const [editOwner, setEditOwner] = useState<{
    draftKey: string;
    cluster: EditCluster;
  } | null>(null);
  const blockCluster =
    activeCluster ??
    (editOwner?.draftKey === editDraftKey ? editOwner.cluster : null);
  /** A stored body as the edit field's text plus `cluster`'s trailing refs.
   *  Pure, so the item's current copy can be read in render. */
  function editBodyParts(
    stored: string,
    cluster: EditCluster,
  ): {
    text: string;
    refs: BodyRef[];
    jiraRefs: string[];
  } {
    // Native: numeric refs → chips; any trailing Jira line rides back in `text`
    // so an unedited save can't drop it. Jira: the mirror.
    if (cluster === null) return { text: stored, refs: [], jiraRefs: [] };
    return splitBodyRefBlock(stored, cluster);
  }
  const edit = useEditTitleBody({
    onSave: ({ title, body }, begin) => {
      // The block cluster's chips own the trailing ref block — re-compose from
      // the stripped text + its chips, never the raw body (that would double
      // the refs).
      let finalBody = body;
      if (blockCluster === "jira")
        finalBody = composeBodyWithJiraRefs(body, jiraChips);
      else if (blockCluster === "native")
        finalBody = composeBodyWithRefs(body, linkedIssues);
      // Retarget only when the picker actually moved: an unchanged base is
      // still a forge write, and GitHub rejects one on a stacked PR.
      const base =
        editBase && editBase !== (savedEditBase ?? details.data?.baseRefName)
          ? editBase
          : undefined;
      sentEditBaseRef.current = base;
      return editPr.mutateAsync({
        number,
        title,
        body: finalBody,
        base,
        attachments: begin?.(finalBody),
      });
    },
    successToast: updatedToast("pr", prNoun),
    fresh:
      details.data === undefined || detailsStale
        ? null
        : {
            title: details.data.title,
            body: editBodyParts(details.data.body, blockCluster).text,
          },
    attach: {
      draftKey: editDraftKey,
      kind: "pr",
      noun: prNoun,
      seedBody: (stored, submitted) => partialSaveText(stored, submitted),
      onPartialSaved: () => {
        const sent = sentEditBaseRef.current;
        if (sent !== undefined) setSavedEditBase(sent);
      },
      reread: () =>
        rereadEditedItem(
          queryClient,
          prDetailsOptions(repoPath, number, lens).queryKey,
        ),
    },
  });
  const editAttachOwner = useAttachmentOwner("pr-edit", true);
  const editAttachGate = useAttachmentSupport({
    forge: forge.data,
    access: writeAccess.data,
    enabled: edit.open,
  });
  const editAttachments = useDraftAttachments({
    draftKey: editDraftKey,
    owner: editAttachOwner,
    gateReason: editAttachGate,
    holdReason: null,
    writeDraft: (key, update) => {
      if (edit.ownsDraft(key))
        edit.form.setFieldValue("body", (prev) => update(prev));
    },
  });
  // A save carrying images and a generation never overlap: a partial save
  // re-seeds the description, which must not land under a stream.
  const editSavingImages = editAttachments.posting > 0;
  // The edit's own save already sent its text: Generate would rewrite it.
  const editSaveRunning = useOwnEditSaveRunning(edit.form);
  // Local branches for the base picker, fetched only while the dialog is open.
  // The PR's current base is force-kept: it may be archived, or (fork/upstream
  // lens) have no local branch at all, and it must stay displayable either way.
  const { items: branchItems, annotations: branchAnnotations } =
    useBranchPickerOptions(repoPath, edit.open, [
      details.data?.baseRefName,
      defaultBranch.data,
    ]);
  const currentBase = details.data?.baseRefName ?? "";
  const baseItems =
    currentBase && !Object.hasOwn(branchItems, currentBase)
      ? { [currentBase]: currentBase, ...branchItems }
      : branchItems;
  // Shared chip state machine — enabled only while the edit dialog is open. The
  // body's own trailing refs are peeled into chips at open (`resetWith` in
  // openEdit), so body text and chips are never two sources of truth.
  const {
    chips: linkedIssues,
    resetWith: resetLinkedIssues,
    toggleKeyword: toggleIssueKeyword,
    remove: removeIssue,
    pick: pickIssue,
    pinCandidates: pinIssueCandidates,
    upsertFromDraft: upsertAiIssues,
  } = useLinkedIssueChips({
    repoPath,
    lens,
    enabled: canLinkIssues && edit.open,
    headBranch: details.data?.headRefName ?? null,
    commitSubjects: details.data?.commits.map((c) => c.headline) ?? [],
  });
  // Jira mention chips — the Bitbucket-only sibling cluster on the edit path.
  const {
    chips: jiraChips,
    resetWith: resetJiraChips,
    remove: removeJiraChip,
    pick: pickJiraChip,
    pinCandidates: pinJiraCandidates,
    upsertFromDraft: upsertAiJira,
  } = useJiraMentionChips({
    repoPath,
    enabled: canJiraMention && edit.open,
    headBranch: details.data?.headRefName ?? null,
    commitSubjects: details.data?.commits.map((c) => c.headline) ?? [],
    link: jiraLink.data ?? null,
  });
  /** Follows `cluster`'s chips to a stored body's parts inside the same edit
   *  session, so a run pressed before it still lands its proposals. Either
   *  hook's reset is safe while it is disabled: it skips its title probes then. */
  function followEditChips(
    parts: { refs: BodyRef[]; jiraRefs: string[] },
    cluster: EditCluster,
  ) {
    if (cluster === "native") resetLinkedIssues(parts.refs, { follow: true });
    else if (cluster === "jira")
      resetJiraChips(parts.jiraRefs, { follow: true });
  }
  // Marks the active cluster changed by the user, so no follow resets it.
  function markEditChipsTouched() {
    if (editFollowRef.current) editFollowRef.current.chipsTouched = true;
  }
  // Follows the PR into its open edit dialog. The base moves only while the
  // picker holds its seed; the chips reset only while the user hasn't changed
  // the cluster (extraction adds chips after open, so the list can't say
  // "untouched"). A cluster newly turning on takes the stored block over only
  // while its chips are unchanged and the description still holds what the
  // hook last recorded (a value compare can't tell a reference the user deleted
  // from one the text follow stripped); otherwise the cluster counts as touched.
  const followEdit = useEffectEvent(
    (
      open: boolean,
      draftKey: string,
      base: string | undefined,
      stored: string | undefined,
      cluster: EditCluster,
    ) => {
      const record = editFollowRef.current;
      if (!open || record === null || record.draftKey !== draftKey) return;
      if (base === undefined || stored === undefined) return;
      if (record.base.seen !== base) {
        record.base.seen = base;
        if (base !== record.base.seeded && editBase === record.base.seeded) {
          setEditBase(base);
          record.base.seeded = base;
        }
      }
      if (cluster !== record.cluster) {
        record.cluster = cluster;
        if (cluster === null) return;
        setEditOwner({ draftKey, cluster });
        if (record.chipsTouched) return;
        const baseline = edit.untouchedBaseline("body");
        if (baseline === "seeded") {
          const parts = editBodyParts(stored, cluster);
          record.refsKey = editRefsKey(parts);
          followEditChips(parts, cluster);
          return;
        }
        // A re-seed holds the stored block in the text itself, which the text
        // follow never strips: move a trailing block out of the text into the
        // chips, else leave the text owning its references once.
        if (baseline === "reseeded") {
          const parts = editBodyParts(edit.form.getFieldValue("body"), cluster);
          const refs = cluster === "native" ? parts.refs : parts.jiraRefs;
          if (refs.length > 0) {
            edit.writeUntouched("body", parts.text);
            record.refsKey = editRefsKey(parts);
            followEditChips(parts, cluster);
            return;
          }
        }
        record.chipsTouched = true;
        return;
      }
      const parts = editBodyParts(stored, cluster);
      const refsKey = editRefsKey(parts);
      if (record.chipsTouched || refsKey === record.refsKey) return;
      record.refsKey = refsKey;
      followEditChips(parts, cluster);
    },
  );
  const followBase = detailsStale ? undefined : details.data?.baseRefName;
  const followBody = detailsStale ? undefined : details.data?.body;
  useLayoutEffect(() => {
    followEdit(edit.open, editDraftKey, followBase, followBody, blockCluster);
  }, [edit.open, editDraftKey, followBase, followBody, blockCluster]);
  const prGen = useGeneratePrDescription(repoPath);
  const composerRef = useRef<MarkdownEditorHandle>(null);
  // The generate-commit-message binding's title suffix. The chord itself lives in
  // EditTitleBodyDialog; this is only the label, so a rebinding drives both.
  const generateHint = useGenerateChordHint();

  const onError = (e: unknown) => toastError(e);

  // Deferred into the handler: calling makeQuoteReply(ref) during render made the
  // React Compiler bail out of this whole component (refs-in-render rule).
  const quoteReply = (body: string) => {
    // Every quotable body — the description and each rendered comment — belongs to
    // the PR on screen, which mid-switch is the previous one, while the draft it
    // would land in is keyed to the new one.
    if (detailsStale) return;
    makeQuoteReply({ composerRef, setBody: compose.set })(body);
  };

  // GitLab + Bitbucket approve/unapprove — one toggle keyed on whether the viewer
  // approved. GitLab's `user_can_approve` is unreliable on Free (false even when
  // approving works), so don't pre-disable; permission errors surface via toast.
  // The approval status lives in a SEPARATE query, so flip it optimistically —
  // otherwise the label lags a full approve-POST + refetch. Success invalidation
  // reconciles; errors roll back.
  async function toggleApproval() {
    if (detailsStale) return;
    const approved = approvals.data?.viewerHasApproved ?? false;
    const action = approved ? unapprovePr : approvePr;
    // Must mirror usePrApprovals' key exactly — its lens segment is always the
    // literal "origin"; a mismatch makes this optimistic flip a no-op.
    const key = [
      "repo",
      repoPath,
      "pr",
      "origin",
      number,
      "approvals",
    ] as const;
    // Cancel any in-flight approvals refetch first — otherwise it can resolve
    // AFTER this optimistic flip and silently revert the click (the approval
    // state lives in a separate query, so nothing else guards it).
    await queryClient.cancelQueries({ queryKey: key });
    const prev = queryClient.getQueryData<ApprovalState>(key);
    const login = forge.data?.login ?? "";
    if (prev) {
      queryClient.setQueryData<ApprovalState>(key, {
        ...prev,
        viewerHasApproved: !approved,
        approvedBy: approved
          ? prev.approvedBy.filter((u) => u !== login)
          : login && !prev.approvedBy.includes(login)
            ? [...prev.approvedBy, login]
            : prev.approvedBy,
        // Approving clears a requested-changes reviewer state server-side
        // (validated live); unapproving doesn't restore it.
        viewerRequestedChanges: approved ? prev.viewerRequestedChanges : false,
      });
    }
    try {
      await action.mutateAsync(number);
      toast.success(approved ? "Approval revoked" : `Approved this ${prNoun}`);
    } catch (e) {
      if (prev) queryClient.setQueryData(key, prev);
      onError(e);
    }
  }

  // Request changes — a true toggle on Bitbucket (revoke works on every plan);
  // one-shot on GitLab (the direct undo is Premium-only; approving clears it). Same
  // optimistic flip as the approve toggle — the state lives in the separate
  // approvals query.
  async function requestChanges() {
    if (detailsStale) return;
    const requested = approvals.data?.viewerRequestedChanges ?? false;
    // Already requested on GitLab: the button is a focusable state indicator
    // (its title says how to clear); a re-click must not fire the Premium-only
    // undo path. Bitbucket falls through to the revoke below.
    if (requested && !canUnrequestChanges) return;
    if (requestHeldForImages(requested) || requestHeldForAttaching(requested))
      return;
    const reqFor = entityKey;
    // What the press showed wins: a draft held then stays out even if the hold
    // lifts before the send.
    const heldAtPress = conversationHold.composer;
    // Same as toggleApproval: mirror usePrApprovals' literal "origin" lens segment.
    const key = [
      "repo",
      repoPath,
      "pr",
      "origin",
      number,
      "approvals",
    ] as const;
    // Same guard as toggleApproval: cancel an in-flight approvals refetch so it
    // can't land after the optimistic flip and revert it.
    await queryClient.cancelQueries({ queryKey: key });
    const draft = compose.value.trim();
    // Both writes go through the hooks' live repository and lens, so a
    // selection moved during the cancel would send either to another PR.
    if (!liveHold.isOn(reqFor)) {
      toast.warning(
        requested
          ? `The change request on #${number} wasn't withdrawn because another ${prNoun} was opened meanwhile.`
          : `Changes weren't requested on #${number} because another ${prNoun} was opened meanwhile.${
              draft !== "" ? " Your draft is kept." : ""
            }`,
      );
      return;
    }
    const prev = queryClient.getQueryData<ApprovalState>(key);
    if (prev) {
      queryClient.setQueryData<ApprovalState>(key, {
        ...prev,
        viewerRequestedChanges: !requested,
      });
    }
    if (requested) {
      try {
        await unrequestChangesPr.mutateAsync(number);
        toast.success("Change request revoked");
      } catch (e) {
        if (prev) queryClient.setQueryData(key, prev);
        onError(e);
      }
      return;
    }
    const submittedFor = entityKey;
    // A held conversation still takes the change request (a review action, not
    // a comment), but not the draft, which stays in the box. A hold at the press
    // or at the send withholds it; the reason is the one still in effect.
    const live = liveHold.read(reqFor);
    const heldNow = live ? live.composer : heldAtPress;
    const heldReason = heldNow ?? heldAtPress;
    const withheld = heldReason !== null && draft !== "";
    try {
      await requestChangesPr.mutateAsync({
        number,
        body: withheld ? "" : draft,
      });
      if (withheld) {
        toast.warning(requestedWithoutCommentMessage(heldReason));
        return;
      }
      toast.success("Requested changes");
      // Under a hold the box is left alone even when it read empty: an image
      // still staging into it lands after the send, and a clear would drop it.
      if (heldReason !== null) return;
      compose.clearFor(submittedFor);
      endDraftAttachments(draftKeyFor("pr-comment", submittedFor));
    } catch (e) {
      if (prev) queryClient.setQueryData(key, prev);
      onError(e);
    }
  }

  async function submitComment() {
    const body = compose.value.trim();
    if (!body || detailsStale || conversationHold.composer !== null) return;
    // Clear the draft immediately (the perceived-speed win) and append the
    // synthetic comment optimistically; on error restore the draft, but only if
    // that PR's composer is still empty so we never clobber newly-typed text.
    const submittedFor = entityKey;
    const draftKey = draftKeyFor("pr-comment", submittedFor);
    const ticket = beginAttachmentPost(
      draftKey,
      body,
      hostedImagesFor(mentions.refs?.repoPath, mentions.ghHost) !== undefined,
    );
    compose.set("");
    try {
      const outcome = await comment.mutateAsync({
        number,
        body,
        author: forge.data?.login ?? "You",
        attachments: ticket?.refs,
        postToken: ticket?.token,
      });
      // A partial post says so in the strip above the editor instead.
      if (failedAttachmentsOf(outcome).length === 0)
        toast.success("Comment added");
      const failed = landCommentPost(draftKey, ticket, body, outcome);
      if (failed !== null)
        compose.setFor(submittedFor, (prev) =>
          withFailedReferences(prev, failed),
        );
    } catch (e) {
      failCommentPost(ticket);
      compose.setFor(submittedFor, (prev) => (prev.trim() ? prev : body));
      latchIfArchived(submittedFor, e);
      onError(e);
    }
  }

  // A typed draft rides Close/Reopen rather than being discarded by them. Gated
  // on `canComment` and a live composer so the labels below never promise a
  // comment the provider or a read-only conversation won't take.
  const draftRidesStateChange =
    canComment && conversationHold.composer === null && !!compose.value.trim();
  // A riding draft waits for a stage in flight, like Comment does.
  const rideHold =
    draftRidesStateChange && attachments.attaching ? ATTACHING_REASON : null;

  /** Posts the riding draft ahead of a state change. False means the comment
   *  failed and the state change is abandoned: the draft stays put for a retry,
   *  so a lost note can never be the price of a failed close. The caller says
   *  whether the draft rides. */
  async function postRidingDraft(rides: boolean): Promise<boolean> {
    if (!rides) return true;
    const body = compose.value.trim();
    const submittedFor = entityKey;
    const draftKey = draftKeyFor("pr-comment", submittedFor);
    const ticket = beginAttachmentPost(
      draftKey,
      body,
      hostedImagesFor(mentions.refs?.repoPath, mentions.ghHost) !== undefined,
    );
    try {
      const outcome = await comment.mutateAsync({
        number,
        body,
        author: forge.data?.login ?? "You",
        attachments: ticket?.refs,
        postToken: ticket?.token,
      });
      // Only a landed comment clears the draft; images it posted without stay.
      const failed = landCommentPost(draftKey, ticket, body, outcome);
      if (failed !== null) compose.setFor(submittedFor, () => failed);
      else compose.clearFor(submittedFor);
      return true;
    } catch (e) {
      failCommentPost(ticket);
      latchIfArchived(submittedFor, e);
      onError(e);
      return false;
    }
  }

  async function doClose() {
    // Re-checked in the handler: the footer disables on the same hold, but a
    // click can land across a selection switch before the disable repaints.
    if (busy || detailsStale || triageBlocked || rideHold !== null) return;
    // `closePr` follows the live repo once the awaits below have run.
    const closeIn = repoPath;
    // Captured before the await: posting clears the draft, and the error arm
    // below has to know a comment already went out.
    const withComment = draftRidesStateChange;
    // Whether the draft actually rides, settled after the confirm: the
    // conversation can go read-only while it is open.
    let rides = false;
    const closeFor = entityKey;
    // `run` reads focus ownership before the confirm dialog takes focus: only a
    // close fired from inside the footer may move focus when the footer swaps.
    await footerFocus.run({
      footer: openFooterRef.current,
      target: "reopen",
      key: closeFor,
      prepare: async () => {
        // Ahead of the riding draft: a cancelled confirm must leave the comment
        // unposted.
        const ok = await useConfirm.getState().ask({
          title: `Close ${prNoun} #${number}?`,
          body: `Everyone watching is notified and the ${prNoun} leaves the open list. Reopening puts it back, but the notification can't be unsent.${
            withComment ? " Your draft posts as a comment first." : ""
          }`,
          confirmLabel: withComment ? "Close with comment" : `Close ${prNoun}`,
          holdOffline: true,
        });
        // Ahead of the riding draft too: a close refused offline posts nothing.
        if (!ok || refuseWhileOffline()) return false;
        // The riding post follows the live repo too, so a switch under the
        // prompt sends neither write.
        if (
          refuseIfSwitched(
            closeIn,
            withComment ? "nothing was posted or closed" : "nothing was closed",
          )
        )
          return false;
        // The riding post goes through the hook's live lens, so a selection
        // moved under the prompt would post to another PR.
        if (withComment && !liveHold.isOn(closeFor)) {
          toast.warning(
            `#${number} wasn't closed because another ${prNoun} was opened while the prompt was up. Nothing was posted. Your draft is kept.`,
          );
          return false;
        }
        // The user confirmed a close WITH the comment; closing without it is a
        // different action, so a hold that landed under the confirm closes
        // nothing and keeps the draft.
        const live = liveHold.read(closeFor);
        const heldNow = live ? live.composer : conversationHold.composer;
        if (withComment && heldNow !== null) {
          toast.warning(closeWithheldMessage(number, heldNow));
          return false;
        }
        rides = withComment;
        // Again below the riding post: the connection can drop while it runs,
        // and a comment that went out is named in the refusal.
        if (!(await postRidingDraft(rides))) return false;
        if (refuseWhileOffline(rides ? RIDING_COMMENT_CLOSE_HELD : undefined))
          return false;
        if (
          rides &&
          refuseIfSwitched(
            closeIn,
            `your comment was posted, but the ${prNoun} wasn't closed`,
            "before the close started",
          )
        )
          return false;
        return true;
      },
      write: async () => {
        await closePr.mutateAsync({ number, lens });
        // The riding comment posts without the "Comment added" toast the
        // ordinary submit gets, so the confirmation has to account for both.
        toast.success(
          rides
            ? `Closed #${number} and posted your comment`
            : `Closed #${number}`,
        );
      },
      onWriteError: (e) => {
        if (rides)
          toastErrorWithNote(
            e,
            "Your comment was posted, but closing failed — try Close again.",
          );
        else onError(e);
      },
    });
  }

  async function doReopen() {
    if (busy || detailsStale || triageBlocked || rideHold !== null) return;
    // `reopenPr` follows the live repo once the riding post has run.
    const reopenIn = repoPath;
    const withComment = draftRidesStateChange;
    await footerFocus.run({
      footer: reopenFooterRef.current,
      target: "close",
      key: entityKey,
      prepare: async () => {
        if (!(await postRidingDraft(withComment))) return false;
        if (
          withComment &&
          refuseIfSwitched(
            reopenIn,
            `your comment was posted, but the ${prNoun} wasn't reopened`,
            "before the reopen started",
          )
        )
          return false;
        return true;
      },
      write: async () => {
        await reopenPr.mutateAsync({ number, lens });
        toast.success(
          withComment
            ? `Reopened #${number} and posted your comment`
            : `Reopened #${number}`,
        );
      },
      onWriteError: (e) => {
        if (withComment)
          toastErrorWithNote(
            e,
            "Your comment was posted, but reopening failed — try Reopen again.",
          );
        else onError(e);
      },
    });
  }

  async function confirmMerge() {
    // A press on a dialog still animating out after a switch to another PR
    // would merge that PR: only an open dialog's live session merges.
    if (!mergeOpen || mergeSession === null) return;
    // The dialog can sit open across a disconnect; its confirm holds on the same
    // verdict, and this refuses a press that lands before the hold repaints.
    if (refuseWhileOffline()) return;
    // The dialog's holds re-read at the press, for a pull request that stopped
    // being open, a rule or a lost head that lands before the hold repaints.
    if (mergeNotOpen || mergeGuardMissing || mergeMethodHold !== undefined)
      return;
    // An emptied title holds the confirm; this refuses a press or chord that
    // lands before the hold repaints. The message is read before any await.
    if (mergeMessageHold(mergeDraft.rows, mergeDraft.plan) !== null) return;
    const { squashMessage, mergeMessage } = mergeMessagesToSend(
      mergeDraft.rows,
      mergeDraft.plan,
    );
    const edited = squashMessage !== undefined || mergeMessage !== undefined;
    const session = mergeSession;
    setMergeFailure(null);
    // Stale-view guard: the head sha the user is looking at (the same oid the
    // AI-review path uses), which the forge refuses once the head moved. An
    // edited message binds to the head its defaults were read at instead, so it
    // never lands on commits it doesn't describe.
    const viewSha = pr ? prHeadSha(pr) : undefined;
    const sha = edited ? (planHeadSha(mergeDraft.plan) ?? viewSha) : viewSha;
    // The checkbox is hidden/disabled for a default or rule-protected head, but
    // force the flag false here too so a stale `true` can't reach the forge.
    const deleteHead = deleteBranch && !headIsDefault && !headDeletionBlocked;
    // The merge can settle after the view has moved to another PR, whose own merge
    // dialog may be open by then: only close the dialog while this PR is on screen.
    // Toasts and the queue record (keyed per PR) stand: the write happened.
    const startedFor = entityKey;
    const closeDialogIfStillHere = () => {
      if (startedFor === entityKeyRef.current) setMergeOpen(false);
    };
    // A failure that carried an edit keeps the text: on the session it started
    // in, the dialog stays (or, closed mid-flight, reopens with it); a newer
    // session gets the toast alone. An unedited failure closes as before. The
    // defaults read pauses while the merge is pending and has no staleTime, so a
    // kept dialog reads them again at the settle and a retry binds to that head.
    const afterFailedMerge = (e: unknown) => {
      if (!edited) closeDialogIfStillHere();
      else if (session !== null && session === mergeSessionRef.current)
        setMergeFailure({ session, text: presentError(e).summary });
    };
    const mine = { key: entityKey };
    setMergeRunFor(mine);
    try {
      if (mergeAuto) {
        // Arm merge-when-pipeline-succeeds instead of merging now (GitLab-only).
        try {
          await armAutoMerge.mutateAsync({
            number,
            lens,
            strategy: mergeStrategy,
            deleteBranch: deleteHead,
            sha,
            squashMessage,
            mergeMessage,
          });
          closeDialogIfStillHere();
          toast.success(
            `Auto-merge enabled for #${number}${landedIn(repoPath).away} — merges when the pipeline passes`,
          );
        } catch (e) {
          toastErrorFrom(repoPath, e);
          afterFailedMerge(e);
        }
        return;
      }
      try {
        // The queue records below name the request under the remote read here.
        const remoteEpoch = remoteEpochOf(queryClient, repoPath);
        const outcome = await mergePr.mutateAsync({
          number,
          lens,
          stack: nativeStackNumber,
          strategy: mergeStrategy,
          deleteBranch: deleteHead,
          sha,
          squashMessage,
          mergeMessage,
        });
        // A queued merge was accepted but hasn't landed, so announce the state
        // once — mirroring the auto-merge arm — instead of a "Merged" success
        // that the queue detail would immediately contradict.
        if (outcome.queued) {
          // The backend's sentence stands as it came, so its repository rides below.
          if (outcome.cleanupWarning)
            toast.success(outcome.cleanupWarning, {
              description: originNoteFor(repoPath),
            });
          else
            toast.success(
              `Merge queued for #${number}${landedIn(repoPath).away}`,
            );
          // The toast is gone in seconds and nothing fetchable carries queue
          // state, so record it: the chip below is the only lasting sign the
          // merge is waiting rather than done. After an in-app remote change the
          // key may name another remote's request, so nothing is recorded.
          if (remoteUnchangedSince(queryClient, repoPath, remoteEpoch)) {
            markMergeQueued(queuedKey);
            // The warning slot is shared by every PR: a new warning overwrites it
            // (last one wins), while a clear only drops this PR's own, never another's.
            if (outcome.cleanupWarning)
              setQueuedWarning({
                key: queuedKey,
                text: outcome.cleanupWarning,
              });
            else
              setQueuedWarning((prev) =>
                prev?.key === queuedKey ? null : prev,
              );
          }
        } else {
          toast.success(`Merged #${number}${landedIn(repoPath).away}`);
          // Merged for real; a cleanupWarning here means only the post-merge
          // remote head-branch deletion failed. Surface it as a (non-error)
          // warning so the successful merge isn't dressed up as a failure.
          if (outcome.cleanupWarning) {
            toast.warning(outcome.cleanupWarning, {
              description: originNoteFor(repoPath),
              duration: 10000,
            });
          }
        }
        closeDialogIfStillHere();
      } catch (e) {
        // Where the rules are the known reason, say which requirement is unmet
        // alongside the refusal — the same line the strip is already showing, and
        // on GitLab the only place the reason is worded at all (the backend's
        // message deliberately doesn't duplicate this table).
        if (bannerArm === "blocked")
          toastErrorWithNote(
            e,
            noteWithOrigin(
              repoPath,
              gitlabBlockedNote ??
                blockedMergeLine(blockedRequirements, blockedApprovals),
            ),
          );
        else toastErrorFrom(repoPath, e);
        afterFailedMerge(e);
      }
    } finally {
      setMergeRunFor((cur) => (cur === mine ? null : cur));
    }
  }

  const pr = details.data;
  // An in-app Mark-ready fires its own pr-open review: the catch-up poller only
  // covers PRs inside its 14-day window (sync.ts), so a long-lived draft readied here
  // would otherwise never get a first review. Gated by `prOpenEligible` — the SAME
  // eligibility the external catch-up path enforces, so both paths behave identically.
  // That guard, not claim dedup, is what prevents a double review: a manual panel
  // review saves via `saveReview` WITHOUT taking an automation claim, so claim dedup
  // can't see it. The event carries the loaded description as a fallback for the
  // runner's fresh read; the marker-comment lift recovers reviewer notes, so none
  // ride the event.
  async function fireReadyReview() {
    if (!pr) return;
    const headSha = prHeadSha(pr);
    if (!(await prOpenEligible(repoPath, String(number), headSha ?? "")))
      return;
    triggerAutomations({
      kind: "pr-open",
      repoPath,
      base: pr.baseRefName,
      head: pr.headRefName,
      // The forge-reported head: GitHub's capped oldest-first commits list can
      // end short of it, and a wrong head here re-fires pr-sync's paid review.
      headSha,
      title: pr.title,
      // The loaded description rides the event; commit subjects stay empty, as
      // on the catch-up and pr-sync paths.
      body: pr.body,
      commitSubjects: [],
      target: { type: "remote", number },
    });
  }
  // One derivation of which review owns which line-comment threads, shared by the
  // feed and the residual block below it. A placeholder PR's reviews must not claim
  // the shown number's threads, so those wait as if still loading.
  const threadClaims = usePrThreadClaims(
    pr,
    detailsPlaceholder ? undefined : reviewThreads.data?.threads,
  );
  // Guards for the merge dialog's "delete head branch on the remote" checkbox:
  // every forge refuses to delete the DEFAULT branch (so the option is hidden),
  // and a local branch RULE can block deleting the head (so it's disabled with a
  // reason, mirroring the switcher's Delete menu item). Name-keyed against this
  // repo's default — the common same-repo case; a fork PR whose head is
  // coincidentally named like our default is an accepted v1 over-hide — which is
  // why this stays the bare comparison and NOT `promotionLike`, whose same-repo
  // term exists to refuse exactly that match.
  const headIsDefault =
    pr != null &&
    defaultBranch.data != null &&
    pr.headRefName === defaultBranch.data;
  // An agent-session head is never deleted (Resume needs it), whatever the rules say.
  const headDeletionBlock = ((): DeleteBranchBlock | null => {
    if (pr == null) return null;
    if (isSessionBranchName(pr.headRefName)) return "session";
    return isDeletionBlocked(rulesConfig, pr.headRefName) ? "rule" : null;
  })();
  const headDeletionBlocked = headDeletionBlock !== null;
  // Rules and the default branch answer after the open, so either guard can turn on
  // over a tick: drop it then, so no stale true lingers behind a disabled or hidden
  // box and a later answer that lifts the guard finds it unticked.
  useEffect(() => {
    if (headDeletionBlocked || headIsDefault) setDeleteBranch(false);
  }, [headDeletionBlocked, headIsDefault]);
  const fileSections = useMemo(
    () => splitUnifiedDiff(prDiff.data ?? "", { joinTypechanges: true }),
    [prDiff.data],
  );
  // Another record's diff or details: the pane's lines are not this pull request's.
  const diffStale =
    detailsPlaceholder || prDiff.placeholderOf === "otherRecord";
  // This pull request's diff, read at a head the details no longer name.
  const diffHeadPending = !diffStale && prDiff.placeholderOf === "olderHead";
  // Either: the revs the details name are not the painted text's.
  const diffNotOwn = diffStale || diffHeadPending;
  // An older head outranks a moved answer under check, which holds on the
  // pane's own arm (loading, failed or offline) with or without this key's
  // text; an unproven diff, or a target naming no full head, holds on its own
  // reason.
  const headPending: HeadPendingKind | null = (() => {
    switch (true) {
      case diffHeadPending && !prDiff.headUnproven && !prDiff.headUnnamed:
        return headPendingKind(prDiff);
      case !diffStale && prDiff.headChecking:
        return headPendingKind(prDiff);
      default:
        return null;
    }
  })();
  // Until this target's own read answers, nothing proved its head, whatever
  // placeholder is painted (another pull request's diff included): the cold
  // arm holds from the moment this record's details name the target.
  const headCold: HeadPendingKind | null =
    headPending === null && prDiff.headProving ? headPendingKind(prDiff) : null;
  // A target with no full head is this record's own (the details name it only
  // when they are), so it holds over any painted placeholder.
  const headUnproven =
    prDiff.headUnnamed || (!diffStale && prDiff.headUnproven);
  // The Files tab's whole-file reads: the rendered pull request's merge base
  // and head. Read only on that tab, and never for a placeholder's head.
  const diffTarget = pr ? prDiffTarget(pr) : null;
  const contentRevs = usePrContentRevs(
    repoPath,
    shownNumber,
    lens,
    diffTarget,
    section === "files" && !detailsPlaceholder,
  );
  // No binary flag from a previous PR's placeholder diff or details.
  const binaryPaths = useMemo(
    () =>
      diffStale
        ? new Set<string>()
        : binaryRowPaths(pr?.files ?? [], fileSections),
    [diffStale, pr?.files, fileSections],
  );

  // Reset per-PR view state when a different PR is shown — a render-time state
  // adjustment, not an effect. Keyed on the lens-bearing identity, not the number:
  // a lens flip under a mounted view is a different repo's PR at the same number.
  // The same identity re-keys the metadata pickers, whose drafts live inside them.
  const [lastEntity, setLastEntity] = useState(entityKey);
  // The dialogs and confirmations are bound to the PR they were opened on, so a
  // different PR inherits none of them. Run on BOTH edges of a hold: a portaled
  // menu open when it starts is out of reach of `inert`, and state it set while
  // held must not open against the PR that replaces it.
  const closePerPrDialogs = () => {
    setDeletingCommentId(null);
    setDeletingThreadCommentId(null);
    setSubmitOpen(false);
    setDiscardConfirmOpen(false);
    setMergeOpen(false);
    setMergeAuto(false);
    setMergeStrategy("merge");
    setDeleteBranch(false);
    mergeDraft.reset();
    setMergeFailure(null);
    setMergeSession(null);
    edit.setOpen(false);
  };
  // The tree of a takeover left by a PR switch, whose AI walk and prefilter
  // the effect below retires: a store write can't run during render.
  const [leftResolve, setLeftResolve] = useState<string | null>(null);
  if (entityKey !== lastEntity) {
    setLastEntity(entityKey);
    // The conflict-resolution takeover too, held or not.
    if (resolve) setLeftResolve(resolve.worktreePath);
    setResolve(null);
    closePerPrDialogs();
  }
  useEffect(() => {
    if (leftResolve === null) return;
    useConflictResolve.getState().retire(leftResolve);
    setLeftResolve(null);
  }, [leftResolve]);
  // The edit dialog's in-flight generation belongs to the PR it was started on; the
  // cancel is imperative, so it rides an effect rather than the block above.
  useCancelOnIdentityChange(entityKey, prGen.cancel);
  // The selections the panes paint reset when the PR ON SCREEN changes, so a
  // hold keeps the held PR's file and commit in place. `lastShown` also feeds
  // the hold's and the reveal guard's inputs (top).
  if (hold.shownKey !== lastShown) {
    setLastShown(hold.shownKey);
    setSelectedPath(null);
    setSelectedCommitOid(null);
    closePerPrDialogs();
  }
  // A stale oid (a refetch dropped the commit) shows the list, as below.
  const commitDrilled =
    selectedCommitOid !== null &&
    (pr?.commits.some((c) => c.oid === selectedCommitOid) ?? false);
  const commitListShown = section === "commits" && !commitDrilled;
  // A drill-in that leaves without Back (a refetch dropped its commit) lands as
  // Back does, only when it took focus with it and under the PR it was drilled
  // in: when another PR painted instead, the `viewFrame` effect lands the host.
  // Declared before the landing hook, whose effect in this commit takes the arm.
  const drilledUnder = useRef(commitDrilled ? paintedKey : null);
  useLayoutEffect(() => {
    const left = !commitDrilled && drilledUnder.current === paintedKey;
    drilledUnder.current = commitDrilled ? paintedKey : null;
    if (left && commitListShown && selectedCommitOid !== null && focusIsLost())
      commitLanding.leave(selectedCommitOid);
  });
  // Keyed on the painted PR, whose commits the list renders.
  const commitLanding = useCommitRowLanding(paintedKey, commitListShown);
  const openPathRef = useRef<string | null>(null);
  const orderedPrFiles = useFileListOrder(pr?.files ?? []);
  const prFoldHidden = useFoldHidden(
    "pr-files",
    FILE_FILTER_SURFACES["pr-files"].scope,
    prFilesEntity(lens, shownNumber),
  );
  // The open file feeds the diff and the composer as well as the rail. `settled`
  // leaves out the hold: a held PR's details are its own, and counting the hold
  // would move its open file onto `files[0]` while it is held.
  const fileFilter = useFileListFilter({
    ...FILE_FILTER_SURFACES["pr-files"],
    files: orderedPrFiles,
    settled: pr !== undefined && !detailsPlaceholder,
    picked: selectedPath,
    onPick: (path) => {
      if (path !== openPathRef.current)
        useUiStore.getState().noteUserInteraction();
      setSelectedPath(path);
    },
    defaultHidden: prFoldHidden,
  });
  useLayoutEffect(() => {
    openPathRef.current = fileFilter.openPath;
  }, [fileFilter.openPath]);
  const effectivePath = fileFilter.openPath;

  // GitLab's merge sends a stale-view `sha` guard sourced from the forge-reported head.
  // Without one we can't guard, so GitLab disables Merge rather than merge unguarded on
  // an irreversible op; reloading refetches the head. GitHub sends a head only
  // beside an edited message and refuses an edited one when none is known, so this
  // hold is GitLab's.
  const mergeGuardMissing = provider === "gitlab" && pr != null && !pr.headSha;
  // A pull request merged or closed elsewhere holds the open dialog's confirm,
  // outranking the guard and method holds it makes moot.
  const mergeNotOpen = pr != null && pr.state !== "OPEN";
  // The open dialog's method, gated as its menu item is (GitHub, merging now): a
  // setting or branch rule that lands while it is open holds its confirm.
  const mergeMethodHold = (() => {
    if (
      pr == null ||
      mergeAuto ||
      provider === "gitlab" ||
      provider === "bitbucket" ||
      mergeStrategy === "fast_forward"
    )
      return undefined;
    if (isServerMergeDisabled(pr, mergeStrategy))
      return MERGE_METHOD_SETTINGS_REASON;
    if (!isMergeMethodAllowed(rulesConfig, pr.baseRefName, mergeStrategy))
      return MERGE_METHOD_RULE_REASON;
    return undefined;
  })();
  const mergeDialogHold = (() => {
    switch (true) {
      case offlineHold !== undefined:
        return offlineHold;
      case mergeNotOpen:
        return mergeNotOpenReason(pr?.state ?? "", prNoun);
      case mergeGuardMissing:
        return MERGE_GUARD_MISSING_REASON;
      default:
        return mergeMethodHold;
    }
  })();
  // While the dialog is open, a moved head re-reads its defaults: the rows'
  // untouched fields follow the new head's default, and an edited merge binds to
  // it. Keyed per PR, so a switch (which closes the dialog) never counts as a move.
  const mergeHeadSha = pr ? prHeadSha(pr) : undefined;
  const mergeHeadSeen = useRef({ key: entityKey, sha: mergeHeadSha });
  useEffect(() => {
    const seen = mergeHeadSeen.current;
    mergeHeadSeen.current = { key: entityKey, sha: mergeHeadSha };
    if (!mergeOpen || seen.key !== entityKey || seen.sha === mergeHeadSha)
      return;
    void queryClient.invalidateQueries({
      queryKey: mergeMessageDefaultsOptions(
        repoPath,
        number,
        mergeStrategy,
        lens,
      ).queryKey,
      exact: true,
    });
  }, [
    entityKey,
    mergeHeadSha,
    mergeOpen,
    queryClient,
    repoPath,
    number,
    mergeStrategy,
    lens,
  ]);

  // GitHub-only: when every one of the three merge methods is disabled by the repo's
  // settings or by a GitDesktop branch rule, a menu of all-disabled items is useless
  // — disable the Merge trigger itself with an explanation. `null`/unknown server
  // flags never count as disabled, so a failed settings fetch can't trip it.
  // GitLab/Bitbucket gate their methods elsewhere.
  const allMergeMethodsBlocked =
    pr != null &&
    provider !== "gitlab" &&
    provider !== "bitbucket" &&
    (["merge", "squash", "rebase"] as const).every(
      (s) =>
        isServerMergeDisabled(pr, s) ||
        !isMergeMethodAllowed(rulesConfig, pr.baseRefName, s),
    );

  // Auto-merge derived state (GitLab-only). The arm affordance shows only while the
  // head pipeline is in flight; the footer indicator shows once armed. Both classify
  // the pipeline status against the same shared in-flight set as the poll.
  const pipelineInFlight = (PIPELINE_IN_FLIGHT as readonly string[]).includes(
    mergeState.data?.pipelineStatus ?? "",
  );
  const autoMergeArmed = mergeState.data?.autoMergeEnabled ?? false;
  // What a stacked merge lands beyond the PR on screen — null when this PR is
  // unstacked or everything below it already merged, leaving today's copy right.
  // Known stacks gate on the stack's own id, not the detected provider: forge
  // status can be pending or failed here (canMerge deliberately stays on then),
  // which would otherwise drop the disclosure on GitHub and invent one on GitLab.
  // `hostCascades` is the unknown arm's fallback — no stack, so no id to read.
  const stackMerge = stackMergeDisclosure({
    stack: pr?.stack,
    members: pr?.stackMembers,
    membersUnknown: pr?.membersUnknown ?? false,
    stackUnknown: pr?.stackUnknown ?? false,
    prNoun,
    atomic: isNativeStack(pr?.stack),
    hostCascades: providerKey === "github",
  });

  // Approval display (GitLab + Bitbucket): a quiet count shown only when there's
  // something to report — someone approved, or a GitLab Premium project requires
  // N approvals.
  const approval = approvals.data;
  // Approving and requesting changes post a verdict on the head the forge names
  // when it lands, so they hold like Submit review; revoking either vouches for
  // no diff and stays free.
  const approveHeadHold = approval?.viewerHasApproved
    ? null
    : submitReviewHeadHold(headPending, headCold, headUnproven, prNoun);
  const requestChangesHeadHold = approval?.viewerRequestedChanges
    ? null
    : submitReviewHeadHold(headPending, headCold, headUnproven, prNoun);
  const approvalNote =
    approval &&
    (approval.approvalsRequired > 0 || approval.approvedBy.length > 0)
      ? approval.approvalsRequired > 0
        ? `${approval.approvedBy.length} of ${approval.approvalsRequired} approvals`
        : `${approval.approvedBy.length} approval${approval.approvedBy.length === 1 ? "" : "s"}`
      : null;
  // What a control that holds over another PR's placeholder says, in one wording.
  // It ranks BELOW any permission or read-error reason wherever both hold: those
  // never lift on their own and are the ones still true once the switch lands. A
  // hold draws none of it: its controls keep their look inside the inert frame.
  const staleReason = detailsPlaceholder ? PR_SWITCH_LOADING_REASON : undefined;
  const reactionsWait = canReact ? reactionsWaitReason(reactions) : null;
  // Which term of `busy` the composer names, ranked: the switch window outranks a
  // write the viewer started, being the hold they can't have caused themselves.
  // Same scoped terms as `busy`, so it only ever names a write that touches this PR.
  // Each term reads its paused state off the same cache entries `busy` does: a
  // write pressed offline is parked, not running, until the connection returns.
  const composerReason = (() => {
    switch (true) {
      case detailsPlaceholder:
        return staleReason;
      case commentPending:
        return pendingWriteReason(
          writePaused("comment"),
          attachments.posting > 0
            ? uploadingReason(attachments.posting, "posting")
            : COMMENT_POST_PENDING_REASON,
        );
      case mergePending:
        return pendingWriteReason(
          writePaused("merge"),
          `Merging this ${prNoun}…`,
        );
      case stackMergePending:
        return pendingWriteReason(
          isStackMergePendingFor(pausedWrites, nativeStackNumber, lens),
          `Merging stack #${nativeStackNumber}…`,
        );
      case closePending:
        return pendingWriteReason(
          writePaused("close"),
          `Closing this ${prNoun}…`,
        );
      case reopenPending:
        return pendingWriteReason(
          writePaused("reopen"),
          `Reopening this ${prNoun}…`,
        );
      case approvePending:
        return pendingWriteReason(
          writePaused("approve"),
          "Submitting your approval…",
        );
      case unapprovePending:
        return pendingWriteReason(
          writePaused("unapprove"),
          "Revoking your approval…",
        );
      case requestChangesPending:
        return pendingWriteReason(
          writePaused("request-changes"),
          "Requesting changes…",
        );
      case unrequestChangesPending:
        return pendingWriteReason(
          writePaused("unrequest-changes"),
          "Revoking your change request…",
        );
      case armAutoMergePending:
        return pendingWriteReason(
          writePaused("gl-arm-auto-merge"),
          "Enabling auto-merge…",
        );
      case cancelAutoMergePending:
        return pendingWriteReason(
          writePaused("gl-cancel-auto-merge"),
          "Canceling auto-merge…",
        );
      case setDraftPending:
        return pendingWriteReason(
          writePaused("set-draft"),
          "Updating draft status…",
        );
      default:
        return undefined;
    }
  })();
  // The metadata pickers seed from the rendered PR and commit the WHOLE set on
  // close, so one opened mid-switch would write the previous PR's members under
  // the new number. Their triggers disable on a reason, so this rides that seam.
  const pickerReason = triageReason ?? staleReason;
  // A review notification's click-through, taken over from the store only once
  // the rendered details are THIS pull request's: a scroll fired against
  // placeholder rows lands on another PR's cards. The Conversation feed owns the
  // anchors, so the handoff waits for that sub-tab too — the hinted tab arrives
  // through `pendingPrSection` in its own commit.
  //
  // The request is consumed only once the feed's reads have answered NOW
  // (`feedAnswered`, never the mount latch, which stays open while a retried
  // read is pending), so no row lands above the target after the one attempt,
  // and never under a placeholder, a hold or a resolve takeover.
  // Retained content counts: a failed refresh keeps rendering it.
  const revealInputsSettled =
    (details.isSuccess || (details.isError && details.data !== undefined)) &&
    !detailsStale &&
    !resolve &&
    feedAnswered;
  useEffect(() => {
    if (pendingReviewId === null || !isSelectedPr) return;
    if (!revealInputsSettled || section !== "conversation") return;
    setRevealReviewId(pendingReviewId);
    setPendingReviewId(null);
  }, [
    pendingReviewId,
    setPendingReviewId,
    isSelectedPr,
    revealInputsSettled,
    section,
  ]);
  // Exactly one attempt. Child layout effects run before this one, so the target
  // row has already scrolled itself if it rendered; a review with no visible body
  // and no state renders no row at all, and dropping the request is the fail-soft
  // there — never a retry loop or a jump to the top of the feed.
  useLayoutEffect(() => {
    if (revealReviewId !== null) setRevealReviewId(null);
  }, [revealReviewId]);

  // An open emoji picker is portaled out of the hold's `inert`, so it closes
  // while the view is stale or still catching up to the selection.
  const reactionPickerHeld = detailsStale || !isSelectedPr;
  const threadActive =
    isSelectedPr &&
    section === "conversation" &&
    !resolve &&
    !!pr &&
    !detailsStale &&
    feedReady;
  const jumpRef = useThreadJumpHotkeys(threadActive);
  const visitKey = useRepoVisitKey(repoPath);
  const find = useFindScope({
    scopeKey: `${visitKey}:${hold.shownKey}`,
    available: threadActive,
    rowPad: "px-4",
    revealInScrollHost: true,
  });
  // Every term the composer itself is gated on rides here too.
  useFocusCommentAction(() => composerRef.current?.focus(), {
    threadActive,
    canComment,
    composerHold: conversationHold.composer,
  });

  const detailPane = resolveDetailPane({
    pending: details.isPending,
    error: details.isError,
    hasData: details.data !== undefined,
    paused: details.isPaused,
    fetching: details.isFetching,
  });
  // A pressed Retry resets the never-loaded read to pending, swapping the error
  // for the skeleton. Every arm's root is the same host div, so React keeps that
  // node through the swap and on into the loaded pull request, and focus lands
  // there.
  const { hostRef, retryRef } = useRetryFocusRescue(
    detailPane === "error" && details.isError,
  );
  const viewRef = useRef<HTMLDivElement | null>(null);
  const setHostNode = useCallback(
    (node: HTMLDivElement | null) => {
      viewRef.current = node;
      hostRef(node);
    },
    [hostRef],
  );
  // The framed host is also find's pane root; the resolve host is not.
  const findPaneRef = find.paneRef;
  const setFramedNode = useCallback(
    (node: HTMLDivElement | null) => {
      setHostNode(node);
      findPaneRef(node);
    },
    [setHostNode, findPaneRef],
  );
  // A landing (mount, or an `<Activity>` show, which replays this setup) takes
  // focus that was lost: a reveal leaves it on the hidden tab's control.
  useLayoutEffect(() => {
    if (focusIsLost()) viewRef.current?.focus({ preventScroll: true });
  }, []);
  // No answer for the shown PR yet. Its placeholder is never painted here: past the
  // hold it is the PR the hold left, and it would flash back over the new one. A
  // tab arrival that lags the live selection shows this frame too, never the PR
  // the view still renders.
  const showsLoadingFrame =
    reveal.revealing ||
    detailPane === "skeleton" ||
    (hold.phase === "loading" && detailsPlaceholder);
  // The chip's pending scroll, taken in the commit that mounts the tasks section
  // (it lands with the feed, so a bare frame after the click can miss it) and
  // run a frame later unless the user pressed or keyed since the chip's press
  // and focus isn't lost. A request armed for another PR retires at the swap,
  // and one left behind by a move off the Conversation section retires there.
  const tasksSectionShown =
    section === "conversation" && canTasks && feedReady && !showsLoadingFrame;
  useLayoutEffect(() => {
    if (tasksScrollFor === null) return;
    if (tasksScrollFor !== hold.shownKey || section !== "conversation") {
      setTasksScrollFor(null);
      tasksJump.disarm();
      return;
    }
    if (!tasksSectionShown) return;
    const tasksEl = document.getElementById("pr-tasks-section");
    if (!tasksEl) return;
    setTasksScrollFor(null);
    tasksJump.commit(
      (owed) => owed === tasksScrollFor,
      (_owed, claim) => {
        if (!claim || !tasksEl.isConnected) return;
        tasksEl.scrollIntoView({ block: "nearest", behavior: "auto" });
        // The chip sits in the header the column scrolls, so a jump that hid
        // it hands focus to the section it showed.
        keepFocusInView(columnRef.current, tasksEl);
      },
    );
  }, [tasksScrollFor, hold.shownKey, section, tasksSectionShown, tasksJump]);
  // The frame stands in for the LIVE selection, never the lagging `number` (a
  // reveal frame paints before it catches up). Whether a cached list row lays
  // its header out is decided once per selection and latched: a row landing
  // mid-frame would re-lay it, so a frame begun without one keeps its skeleton
  // rows until the PR itself lands. Cleared whenever the frame isn't shown.
  const [frameRow, setFrameRow] = useState<{
    key: string | null;
    row: PrInfo | undefined;
  } | null>(null);
  if (!showsLoadingFrame) {
    if (frameRow !== null) setFrameRow(null);
  } else if (frameRow === null || frameRow.key !== liveKey) {
    setFrameRow({
      key: liveKey,
      row:
        liveKey === null
          ? undefined
          : cachedPrRow(queryClient, repoPath, lens, entityKeyNumber(liveKey)),
    });
  }
  // A stack hop lands its focus back on the member's row once that PR is on
  // screen; until then the hold's sink (or the loading frame) has it. Focus the
  // user moved out of the view in the meantime stays where they put it.
  useLayoutEffect(() => {
    const member = stackHopRef.current;
    if (member === null || hold.holding || showsLoadingFrame) return;
    stackHopRef.current = null;
    const host = viewRef.current;
    const active = document.activeElement;
    if (member !== shownNumber || !host) return;
    if (active !== document.body && !host.contains(active)) return;
    host
      .querySelector<HTMLElement>(`[data-row="${member}"][aria-current="true"]`)
      ?.focus();
  }, [hold.holding, showsLoadingFrame, shownNumber]);
  // A swap that unmounts the focused node (another PR shown, or an arm change)
  // would drop focus to <body>; land it on the host. The arms are tested in the
  // render's own order. Change-only, so a mount never takes focus from elsewhere.
  const viewArm = (() => {
    switch (true) {
      case showsLoadingFrame:
        return "loading";
      case detailPane === "offline":
        return "offline";
      case detailPane === "error" || !pr:
        return "error";
      case Boolean(resolve):
        return "resolve";
      default:
        return "content";
    }
  })();
  // The painted PR too: the thread remounts on it, after the shown key moved.
  const viewFrame = `${viewArm}:${hold.shownKey}:${paintedKey}`;
  const lastViewFrame = useRef(viewFrame);
  useLayoutEffect(() => {
    if (lastViewFrame.current === viewFrame) return;
    lastViewFrame.current = viewFrame;
    if (document.activeElement === document.body)
      viewRef.current?.focus({ preventScroll: true });
  }, [viewFrame]);
  // A files read with nothing to draw: the Files tab shows its notice alone.
  const filesMissing =
    pr !== undefined && pr.filesUnknown && pr.files.length === 0;
  // With no file rows the pane is absent, so the tab shows a failed diff's
  // Retry itself; otherwise the pane does (`diffFailedNoSlot`).
  const diffFailedUnshown =
    section === "files" && filesMissing && refreshFailed(prDiff);
  const filesRailShown =
    section === "files" &&
    !showsLoadingFrame &&
    pr !== undefined &&
    !filesMissing;
  // No diff loaded means no file diff: an empty section synthesized from the
  // missing text would render as "No changes to show" through a cold outage.
  // A placeholder (an older head's diff, or another record's) without the
  // file's section says nothing about it either, so the slot shows its read.
  const fileSection = effectivePath
    ? fileSections.get(effectivePath)
    : undefined;
  const fileDiff =
    effectivePath &&
    prDiff.data !== undefined &&
    (fileSection !== undefined || !prDiff.isPlaceholderData)
      ? {
          filePath: effectivePath,
          text: fileSection ?? "",
          isBinary: sectionIsBinary(fileSection ?? ""),
          isTruncated: false,
        }
      : undefined;

  // A failed diff read whose selected slot has nothing to draw (no text, an
  // older text without that file, or no file to select) shows its Retry in
  // place of the slot; a slot the older text can draw keeps it and its Retry.
  const diffFailedNoSlot = refreshFailed(prDiff) && fileDiff === undefined;
  const diffRetry = useDiffRetryOwner(
    diffFailedUnshown || (filesRailShown && diffFailedNoSlot),
  );
  // Every arm but the resolve view renders inside the same host and frame, so the
  // frame's focus sink survives an arm swap and the hold dims whichever arm the
  // held PR showed. The resolve view replaces the sections: host node, no frame.
  const framed = (content: ReactNode) => (
    <div
      ref={setFramedNode}
      tabIndex={-1}
      data-focus-rescue=""
      className="flex h-full flex-col outline-none"
      onKeyDown={find.onPaneKeyDown}
      {...heldParentProps(hold.holding)}
    >
      {/* Busy only during a hold, whose inert frame blocks edits through the field;
          a refresh of the held PR can still change the count. */}
      <DetailRailFilterStatus
        filter={fileFilter.rail}
        blank={!filesRailShown}
      />
      <HeldFrame
        holding={hold.holding}
        className="flex h-full min-h-0 flex-col"
      >
        {content}
      </HeldFrame>
    </div>
  );
  // The footers' gates, shared by their JSX and their toast clearance. The
  // clearance runs above every early return, so it also requires the loaded view
  // to be the arm painted (no loading frame, offline or error arm, or resolve).
  const openFooterShown =
    pr?.state === "OPEN" && (canChangeState || canMerge || canWrite);
  const reopenFooterShown =
    pr?.state === "CLOSED" && canChangeState && provider !== "bitbucket";
  const loadedViewPainted =
    !showsLoadingFrame &&
    detailPane !== "offline" &&
    detailPane !== "error" &&
    pr !== undefined &&
    !resolve;
  const openFooterRef = useRef<HTMLDivElement>(null);
  const reopenFooterRef = useRef<HTMLDivElement>(null);
  useToastClearance(openFooterRef, loadedViewPainted && openFooterShown);
  useToastClearance(reopenFooterRef, loadedViewPainted && reopenFooterShown);
  // The split Checkout's gate (open PR, write access, loaded header painted),
  // so the palette opens the worktree popover only where its control stands.
  const worktreeCheckout = useRef<PrWorktreeCheckoutHandle>(null);
  useHotkeyAction(
    "pr-checkout-worktree",
    () => worktreeCheckout.current?.openFromPalette(),
    isSelectedPr &&
      !detailsStale &&
      loadedViewPainted &&
      pr?.state === "OPEN" &&
      canCheckout &&
      checkoutPlan.state !== "pending" &&
      checkoutSessionHold === null,
  );
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const reopenButtonRef = useRef<HTMLButtonElement>(null);
  const footerFocus = useFooterFocusSwap({
    entityKey,
    closeShown: loadedViewPainted && openFooterShown,
    reopenShown: loadedViewPainted && reopenFooterShown,
    closeRef: closeButtonRef,
    reopenRef: reopenButtonRef,
  });
  if (showsLoadingFrame) {
    // The loaded header's controls, held where they will stand and gated on the
    // list row's state as the loaded ones are on the PR's. With no cached row an
    // open PR is assumed, the common case.
    const row = frameRow?.key === liveKey ? frameRow.row : undefined;
    const rowOpen = row === undefined || row.state === "OPEN";
    const author = row?.author?.login ?? "";
    return framed(
      <PrLoadingFrame
        noun={prNoun}
        title={row?.title}
        number={row?.number ?? number}
        actions={
          <>
            {rowOpen && canCheckout && (
              <span className={CHECKOUT_SPLIT_CLASS}>
                {/* A plan is this PR's only once its own details are in. */}
                {landing?.checkedOut &&
                !detailsPlaceholder &&
                paintedKey === liveKey ? (
                  <span className="inline-flex h-6 shrink-0 items-center gap-1 border border-border bg-background pr-2 pl-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground">
                    <CheckCircleIcon className="size-3" aria-hidden />
                    Checked out
                  </span>
                ) : (
                  <DisabledReasonButton
                    variant="outline"
                    size="xs"
                    disabled
                    reason={PR_SWITCH_LOADING_REASON}
                  >
                    <GitBranchIcon data-icon="inline-start" />
                    Checkout
                  </DisabledReasonButton>
                )}
                <HeldCheckoutCaret
                  number={row?.number ?? number}
                  reason={PR_SWITCH_LOADING_REASON}
                />
              </span>
            )}
            {rowOpen && canEdit && (
              <DisabledReasonButton
                variant="outline"
                size="xs"
                disabled
                reason={PR_SWITCH_LOADING_REASON}
              >
                <PencilSimpleIcon data-icon="inline-start" />
                Edit
              </DisabledReasonButton>
            )}
            <DisabledReasonButton
              variant="outline"
              size="xs"
              disabled
              reason={PR_SWITCH_LOADING_REASON}
            >
              <ArrowSquareOutIcon data-icon="inline-start" />
              {hostName ?? OPEN_IN_BROWSER}
            </DisabledReasonButton>
          </>
        }
        meta={
          row === undefined ? (
            <>
              <Skeleton className="h-5 w-12" />
              <Skeleton className="size-6 rounded-full" />
              <Skeleton className="h-4 w-56 max-w-full" />
            </>
          ) : (
            <>
              <Badge variant={rowOpen ? "default" : "secondary"}>
                {row.isDraft && row.state === "OPEN"
                  ? "Draft"
                  : prStateWord(row.state)}
              </Badge>
              {author ? (
                <ForgeUserAvatar login={author} ghHost={ghHost} decorative />
              ) : null}
              <span>{displayLogin(author)}</span>
              <span>•</span>
              <span className={CONFLICT_BRANCH_CLASS}>{row.headRefName}</span>
              <span>→</span>
              <span className={CONFLICT_BRANCH_CLASS}>{row.baseRefName}</span>
              <Skeleton className="h-4 w-16" />
            </>
          )
        }
        // The editable fields an OPEN pull request draws, in the loaded grid's
        // order; board field values join only for a PR already on a board.
        userFields={[
          ...(rowOpen && canEditLabels ? [false] : []),
          ...(rowOpen && canEditAssignees ? [true] : []),
          ...(canWrite ? [false] : []),
          ...(rowOpen && canEditReviewers ? [true] : []),
        ]}
        tabs={availableSections.map((s) => (
          <Button
            key={s}
            variant={section === s ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={section === s}
            disabled
          >
            {TAB_NAME[s]}
            {TAB_COUNT_SLOT[s] && (
              <span aria-hidden className="invisible">
                (00)
              </span>
            )}
          </Button>
        ))}
        strip={rowOpen}
        composer={
          section === "conversation" && canComment ? (
            <CommentComposer
              value=""
              onChange={() => undefined}
              onSubmit={() => undefined}
              submitLabel="Comment"
              ariaLabel="Leave a comment"
              placeholder="Leave a comment…"
              busy
              disabled
              reason={PR_SWITCH_LOADING_REASON}
              hostedImages={hostedImagesFor(
                mentions.refs?.repoPath,
                mentions.ghHost,
              )}
            />
          ) : null
        }
        footer={rowOpen && (canChangeState || canMerge || canWrite)}
      />,
    );
  }
  if (detailPane === "offline") {
    return framed(
      <DiffPlaceholder message={offlinePendingMessage(`this ${prNoun}`)} />,
    );
  }
  if (detailPane === "error" || !pr) {
    // Offline, deleted, access lost — the class isn't knowable here, so the headline
    // claims only what is: which host the read was aimed at. Naming one class would
    // demote the true reason to the summary beneath. The host goes unnamed when
    // neither its probe nor a saved provider names it.
    const loadFailed = shown
      ? `Couldn't load this ${prNoun} from ${hostName}.`
      : `Couldn't load this ${prNoun} from the remote.`;
    const errorSummary = details.error
      ? presentError(details.error).summary
      : null;
    return framed(
      <DiffPlaceholder
        message={details.isError ? loadFailed : `Could not load this ${prNoun}`}
        action={
          details.isError ? (
            <div className="flex flex-col items-center gap-2">
              {/* The headline can't name the failure class, so the real reason —
                  offline, deleted, no access — lives here. */}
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

  const detailFailed = refreshFailed(details);
  // Only a placeholder paint is "the last opened" PR; a held one is dimmed instead.
  const detailNotice = detailNoticeMessage({
    noun: prNoun,
    isError: detailFailed,
    stale: detailsPlaceholder,
  });

  // Open the Edit dialog: the chips OWN the trailing ref block, so peel any exact
  // `Closes #N` / `Relates to #N` lines off the body into chips (keyword preserved)
  // and open the editor with the STRIPPED text; on save it's re-appended from chips.
  // No tracker ⇒ no chips, open the raw body. `prForGen` aliases the narrowed `pr`
  // because TS doesn't carry the outer `!pr` guard into these hoisted closures.
  const prForGen = pr;
  /** A partial save's read-back as the edit field's text, leaving the chips
   *  alone: they composed its trailing block and hold every change made since.
   *  Block lines the submitted text itself ended with stay in the text. */
  function partialSaveText(stored: string, submitted: string): string {
    if (blockCluster === "native") {
      const typed = splitBodyRefBlock(submitted, "native").refs.map((r) =>
        r.keyword === "closes"
          ? `Closes #${r.number}`
          : `Relates to #${r.number}`,
      );
      return withRefLines(splitBodyRefBlock(stored, "native").text, typed);
    }
    if (blockCluster === "jira") {
      const typed = splitBodyRefBlock(submitted, "jira").jiraRefs.map(
        (key) => `Relates to ${key}`,
      );
      return withRefLines(splitBodyRefBlock(stored, "jira").text, typed);
    }
    return stored;
  }
  function openEditWithChips() {
    // Every seed below is read off the rendered PR, which is the previous one
    // during a switch — an edit opened then would carry its title and body.
    if (detailsStale) return;
    // A kept draft (its save running, or failed while closed) keeps its base
    // pick and chips with its text.
    if (edit.resumeEdit()) return;
    // Seed the base picker from the PR as it stands, so a re-open never carries
    // a previous session's unsaved pick.
    setEditBase(prForGen.baseRefName);
    setSavedEditBase(null);
    // The seed splits under the live cluster. The other cluster starts empty,
    // so one turning on later shows no chip an earlier session picked.
    const parts = editBodyParts(prForGen.body, activeCluster);
    resetLinkedIssues(activeCluster === "native" ? parts.refs : []);
    resetJiraChips(activeCluster === "jira" ? parts.jiraRefs : []);
    setEditOwner({ draftKey: editDraftKey, cluster: activeCluster });
    editFollowRef.current = {
      draftKey: editDraftKey,
      base: { seeded: prForGen.baseRefName, seen: prForGen.baseRefName },
      refsKey: editRefsKey(parts),
      cluster: activeCluster,
      chipsTouched: false,
    };
    edit.openEdit({ title: prForGen.title, body: parts.text });
  }

  // AI title+description generation — shared by the Edit dialog's Generate button
  // and its mod+g chord.
  function runGenerate() {
    // Pinned in the handler, so a reseed before the run's first read can't mix
    // two cycles' chips and generations.
    const resolveIssues = pinIssueCandidates();
    const resolveJira = pinJiraCandidates();
    prGen.generateFromDiff(
      // Reuse the diff already cached by usePrDiff — and, crucially,
      // resolve it from the PR's own diff (not local base..head refs),
      // so this works for fork PRs / unfetched head branches.
      async (settings) => {
        const [text, exclude] = await Promise.all([
          queryClient
            .ensureQueryData(
              prDiffOptions(
                repoPath,
                shownNumber,
                lens,
                prDiffTarget(prForGen),
              ),
            )
            .then(prDiffText),
          aiExcludePatterns(repoPath, settings),
        ]);
        // The rows the review panel builds, read from the diff just awaited.
        const files = forgeFileRows(
          text,
          prForGen.files,
          prForGen.filesUnknown,
        );
        // A forge diff arrives unfiltered and may be cut at the read limit, so
        // it is filtered here and its flag read from the raw text. NEVER write
        // the result back into the query cache: the Files tab, the review
        // threads and the AI review panel read the same string unfiltered.
        const hidden = await filterDiffByAiIgnore({
          repoPath,
          text,
          files,
          exclude,
        });
        return {
          text: hidden.text,
          truncated: reachedForgeReadLimit(text),
          files: hidden.files,
          excludedFiles: hidden.excludedFiles,
          unreadableFiles: unreadableNameCount(hidden),
        };
      },
      prForGen.baseRefName,
      prForGen.headRefName,
      prForGen.commits.map((c) => c.headline),
      (d) => {
        edit.form.setFieldValue("title", d.title);
        edit.form.setFieldValue("body", d.body);
        // Only a cluster on screen takes the model's proposals: the remembered
        // one's chips are written on Save while nobody can see them. Read live,
        // since the cluster can go away while the stream runs.
        const cluster = liveClusterRef.current;
        // Union the model's proposed issue links into the chip cluster (same
        // rules as create — relate-default, dismissed-set, AI sparkle).
        if (cluster === "native") {
          markEditChipsTouched();
          upsertAiIssues({ closes: d.closes, relates: d.relates });
        }
        // Union the model's proposed Jira mentions into the mention cluster.
        if (cluster === "jira") {
          markEditChipsTouched();
          upsertAiJira({ jiraMentions: d.jiraMentions });
        }
      },
      // Labels aren't part of the edit path; the provider, issue and Jira
      // candidates are read under the run's wait.
      async (wait) => {
        const { forge, canLinkIssues, jiraLink } = await resolvePrForgeInputs(
          queryClient,
          repoPath,
          wait,
          { withJira: true },
        );
        const [issueCandidates, jiraCandidates] = await Promise.all([
          resolveIssues(canLinkIssues, wait),
          resolveJira(jiraLink, wait),
        ]);
        return {
          provider: forge?.provider ?? undefined,
          availableLabels: [],
          issueCandidates,
          jiraCandidates: jiraLink ? jiraCandidates : undefined,
        };
      },
      // Reviewer notes aren't part of the edit path.
      undefined,
      // Partial commits and files lists ride into the prompt as disclosure lines.
      prForGen.commitsUnknown,
      prForGen.filesUnknown,
    );
  }

  // A file's unified-diff section by path, so the in-diff thread cards (Files tab)
  // and the Conversation suggestion threads can synthesize a hunk on hunk-less
  // providers (GitLab/Bitbucket) to gain the Apply affordance.
  const fileDiffLookup = (path: string): string | undefined =>
    fileSections.get(path);

  // The inline line-comment composer for the Files tab: only when the provider allows
  // creating a thread, anchored to the selected file (its section prefills a
  // suggestion's code). Absent otherwise ⇒ read-only diff.
  const reviewLineWidget: LineWidget | undefined =
    canCreateThread && effectivePath && !diffStale
      ? {
          enabled: true,
          render: ({ side, line, fromLine, onClose, rowsBehind }) => (
            <ReviewComposer
              repoPath={repoPath}
              number={shownNumber}
              path={effectivePath}
              side={side}
              line={line}
              fromLine={fromLine}
              provider={providerKey}
              fileSection={fileSections.get(effectivePath) ?? ""}
              draftCount={drafts.data?.length}
              canCreateThread={canCreateThread}
              lens={lens}
              onClose={onClose}
              headPending={headPending}
              headCold={headCold}
              headUnproven={headUnproven}
              rowsBehind={rowsBehind}
            />
          ),
        }
      : undefined;

  const isOpen = pr.state === "OPEN";
  // GitHub owns a native stack's bases — retargeting one out from under the stack
  // is rejected, so the edit dialog's picker says why instead of letting the save
  // fail. An inferred (GitLab) chain or an unknown stack stays editable:
  // retargeting mid-chain is legitimate there and the server arbitrates.
  const baseLockedNote =
    pr.stack && isNativeStack(pr.stack)
      ? `Part of stack #${pr.stack.id} — dissolve the stack to change the base branch.`
      : null;
  // Split reviewers so the editable picker only ever manages humans: bot requests
  // (e.g. GitHub Copilot) are display-only chips and must never ride through the
  // popover's onChange as a desired reviewer. GitLab/Bitbucket never set isBot.
  const humanReviewers = pr.reviewers.filter((r) => !r.isBot);
  const botReviewers = pr.reviewers.filter((r) => r.isBot);
  // Completed reviewers — those who already submitted a verdict: they leave gh's
  // `reviewRequests` (so they're gone from `pr.reviewers`) but their review stays in
  // `pr.reviews`. GitHub's own sidebar keeps showing them with their state. A plain
  // derivation, not a hook — this is past the component's early returns.
  const completedReviewers = [
    ...deriveCompletedReviewers(pr.reviews, pr.reviewers),
    ...pr.completedReviewers.map((cr) => ({
      login: cr.user.id,
      label: cr.user.label,
      isBot: cr.user.isBot,
      avatarUrl: cr.user.avatarUrl,
      state: cr.state.toUpperCase(),
    })),
  ];
  // Logins that already render as completed chips. For GitLab/Bitbucket an acted
  // reviewer stays in `pr.reviewers` (the full assigned set — the picker preserves
  // them on save) AND appears in `pr.completedReviewers`, so the read-only pending
  // list filters these out to avoid a duplicate pending+completed chip. GitHub never
  // overlaps (its completed reviewers have already left `pr.reviewers`).
  const completedLogins = new Set(completedReviewers.map((c) => c.login));
  // Resolves whether the edit saved: Thread keeps its editor open on `false`.
  async function saveCommentEdit(
    commentId: string,
    body: string,
  ): Promise<boolean> {
    // The comment id is the rendered PR's while the write addresses `number` —
    // GitLab routes by both, so a mismatched pair edits nothing it showed.
    if (detailsStale) return false;
    try {
      await editComment.mutateAsync({ number, commentId, body });
      toast.success("Comment updated");
      return true;
    } catch (e) {
      onError(e);
      return false;
    }
  }

  async function saveThreadCommentEdit(
    commentId: string,
    body: string,
  ): Promise<boolean> {
    // Same pairing as saveCommentEdit, on the review-thread side.
    if (detailsStale) return false;
    try {
      await editReviewComment.mutateAsync({ number, commentId, body });
      toast.success("Comment updated");
      return true;
    } catch (e) {
      onError(e);
      return false;
    }
  }

  async function toggleReaction(
    subjectId: string,
    content: string,
    active: boolean,
  ) {
    // The subject is the rendered PR's body or one of its comments, while the
    // write and its optimistic patch address `number` — GitLab routes by both, so
    // a mismatched pair awards the wrong note or 404s. The bars are disabled, or
    // inert under a hold, then, on a read-only conversation and until the
    // reactions load; this arm is the belt-and-braces behind them.
    if (
      detailsStale ||
      conversationHold.reactions !== null ||
      reactions.data === undefined
    )
      return;
    const sentOn = entityKey;
    try {
      await toggleReactionMutation.mutateAsync({
        reactionsKey: repoKeys.reactions(repoPath, ["pr", lens, number]),
        number,
        bodyId: details.data?.id ?? "",
        subjectId,
        content,
        active,
      });
    } catch (e) {
      // GitHub's raw permission refusal names a GraphQL mutation; a known hold
      // explains it, otherwise the neutral sentence names both causes.
      if (isPrReactionRefusal(e))
        toast.error(
          liveHold.read(sentOn)?.reactions ?? PR_REACTION_REFUSED_MESSAGE,
        );
      else onError(e);
    }
  }

  // Both take a comment id off the RENDERED pr, which through a switch is the
  // previous one, so either would hide a comment on the PR the viewer just left.
  // The menu items disable on the same wait; these arms back them up.
  async function hideComment(commentId: string, classifier: MinimizeReason) {
    if (detailsStale) return;
    try {
      await minimizeComment.mutateAsync({ commentId, classifier });
      toast.success("Comment hidden");
    } catch (e) {
      onError(e);
    }
  }

  async function unhideComment(commentId: string) {
    if (detailsStale) return;
    try {
      await unminimizeComment.mutateAsync(commentId);
      toast.success("Comment shown");
    } catch (e) {
      onError(e);
    }
  }

  async function saveAssignees(next: ForgeUserRef[]) {
    try {
      await setAssignees.mutateAsync({ number, assignees: next });
    } catch (e) {
      toastError(e);
    }
  }

  async function saveReviewers(next: ForgeUserRef[]) {
    try {
      await setReviewers.mutateAsync({ number, reviewers: next });
    } catch (e) {
      toastError(e);
    }
  }

  async function checkoutHead() {
    // Any checkout in flight refuses another, whichever PR it is for: both write
    // the one working tree. Through a switch the rendered PR isn't the one
    // `number` addresses.
    if (runningCheckout || detailsStale) return;
    // Read at fire time: the promote's claim never re-renders anything.
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    if (refuseWhileOffline()) return;
    try {
      const landed = await checkout.mutateAsync({ number, lens });
      toast.success(`Checked out ${landed}${landedIn(repoPath).away}`);
    } catch (e) {
      toastErrorFrom(repoPath, e);
    }
  }

  async function doCancelAutoMerge() {
    if (detailsStale) return;
    try {
      await cancelAutoMerge.mutateAsync({ number, lens });
      toast.success(`Auto-merge canceled for #${number}`);
    } catch (e) {
      onError(e);
    }
  }

  // Openers reachable from a portaled menu, which a menu already open when a hold
  // starts keeps live outside `inert`: each refuses while the rendered PR isn't
  // the selected one, so nothing it would open lands on the PR that replaces it.
  function openMergeDialog(strategy: MergeStrategy, auto: boolean) {
    if (detailsStale) return;
    // The last session's merge failed with an edit, and this is the same PR,
    // strategy and auto flag: reopen it with its rows, failure and choices.
    const kept =
      mergeFailure !== null &&
      mergeFailure.session === mergeSession &&
      mergeStrategy === strategy &&
      mergeAuto === auto;
    if (!kept) {
      setMergeStrategy(strategy);
      // Decided once at open: a later answer can only drop the tick, never add
      // one, since a box that flips on while the user reaches for it gets
      // unticked by the click.
      setDeleteBranch(
        mergeDeleteStartsTicked({
          pref: rulesConfig.deleteHeadAfterMerge,
          rulesSettled: !rulesSettling,
          defaultBranchKnown: defaultBranch.data != null,
          headIsDefault,
          deletionBlocked: headDeletionBlocked,
          promotion: promotionKind === "configured",
          crossRepository: pr?.crossRepository,
          forgeDeleteFlag: pr?.deleteSourceBranch,
        }),
      );
      setMergeAuto(auto);
      mergeDraft.reset();
      setMergeFailure(null);
      setMergeSession({});
    }
    setMergeOpen(true);
  }
  function askDeleteComment(commentId: string) {
    if (!detailsStale) setDeletingCommentId(commentId);
  }
  function askDeleteThreadComment(commentId: string) {
    if (!detailsStale) setDeletingThreadCommentId(commentId);
  }

  // The delete confirms close functionally: by the settle the dialog may hold
  // another comment, on this PR or the next one.
  async function deleteConversationComment(commentId: string) {
    try {
      await deleteComment.mutateAsync({ number, commentId });
      toast.success("Comment deleted");
    } catch (e) {
      onError(e);
    } finally {
      setDeletingCommentId((cur) => (cur === commentId ? null : cur));
    }
  }

  async function deleteThreadComment(commentId: string) {
    try {
      await deleteReviewComment.mutateAsync({ number, commentId });
      toast.success("Comment deleted");
    } catch (e) {
      onError(e);
    } finally {
      setDeletingThreadCommentId((cur) => (cur === commentId ? null : cur));
    }
  }

  async function discardPendingReview() {
    // Closes only while its PR is on screen: another PR's discard confirm may be
    // open by the settle.
    const startedFor = entityKey;
    // A press on a confirm still animating out after a switch would clear the
    // drafts of the PR that replaced the one it counted.
    if (!discardConfirmOpen || detailsStale) return;
    try {
      await clearDrafts.mutateAsync({
        number: shownNumber,
        // The comments this render's prompt counted.
        shown: drafts.data ?? [],
      });
      if (startedFor === entityKeyRef.current) setDiscardConfirmOpen(false);
    } catch {
      // `useClearReviewDrafts` toasts its own failure here (no `silent` opt-out),
      // and react-query fires that mutation-level handler for a rejected
      // `mutateAsync` too — a catch-toast would double-report.
    }
  }

  // A conflict resolution in flight takes over the whole PR view: the merge lives in
  // an isolated worktree, and ResolveRemotePrView drives its file list, editor and
  // Finish/Discard in place of the PR's normal sections and footer.
  if (resolve) {
    return (
      <div
        ref={setHostNode}
        tabIndex={-1}
        data-focus-rescue=""
        className="flex h-full flex-col outline-none"
      >
        {/* The framed arms' first child too, so leaving this view keeps the
            status node rather than mounting one that already holds text. */}
        <DetailRailFilterStatus filter={fileFilter.rail} blank />
        <header className="space-y-2 border-b px-4 py-3">
          <DetailTitleRow
            heading={
              <>
                {pr.title}{" "}
                <span className="font-normal text-muted-foreground">
                  #{pr.number}
                </span>
              </>
            }
          >
            <Badge variant="secondary" className="capitalize">
              {prStateWord(pr.state)}
            </Badge>
          </DetailTitleRow>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {/* Keyed by name: `clipTitleFromText` sets `title` outside React, so a
                reused node would keep the old name's. */}
            <span
              key={`head-${pr.headRefName}`}
              className={TAKEOVER_BRANCH_CLASS}
              onMouseEnter={clipTitleFromText}
            >
              {pr.headRefName}
            </span>
            <span>→</span>
            <span
              key={`base-${pr.baseRefName}`}
              className={TAKEOVER_BRANCH_CLASS}
              onMouseEnter={clipTitleFromText}
            >
              {pr.baseRefName}
            </span>
          </div>
        </header>
        <ResolveRemotePrView
          repoPath={repoPath}
          number={number}
          head={pr.headRefName}
          base={pr.baseRefName}
          worktreePath={resolve.worktreePath}
          worktreeId={resolve.worktreeId}
          lens={lens}
          aiPaths={resolve.aiPaths}
          onDone={() => closeResolve(resolve.worktreePath)}
        />
      </div>
    );
  }

  // The Merge control's state. `disabled`/`reason` land on the rendered
  // DisabledReasonButton, never the trigger — its own inner useButton swallows
  // activation while blocked, which is what actually keeps an unguarded merge
  // from firing.
  const mergeBlocked =
    busy ||
    writeBlocked ||
    !!offlineHold ||
    pr.isDraft ||
    mergeGuardMissing ||
    allMergeMethodsBlocked;
  // Permission outranks the availability hints: a viewer who can't push can't
  // act on any of them. The wait outranks them in turn — every hint below reads
  // the RENDERED pr, which through a switch is the previous one. `busy` also
  // outranks the static hints: `pr.isDraft` and the rest can stay true while a
  // term of `busy` is in flight for this same PR, and `composerReason` names
  // it — this same string doubles as the hover title while nothing blocks. Offline
  // ranks with the waits, above the hints.
  const mergeReason = (() => {
    switch (true) {
      case writeReason !== undefined:
        return writeReason;
      case staleReason !== undefined:
        return staleReason;
      case busy:
        return composerReason ?? BUSY_HOLD_FALLBACK_REASON;
      case offlineHold !== undefined:
        return offlineHold;
      case pr.isDraft:
        return `Mark the ${prNoun} ready before merging`;
      case mergeGuardMissing:
        return MERGE_GUARD_MISSING_REASON;
      case allMergeMethodsBlocked:
        return "No merge method is enabled by both this repository's settings and its branch rules";
      default:
        return `Merge this ${prNoun}`;
    }
  })();

  // The Conversation feed's details-payload lists, keyed on the wire flags.
  const feedListsNotice = unknownListsNotice({
    prNoun,
    lists: [
      {
        list: "comments",
        unknown: pr.commentsUnknown,
        truncated: pr.commentsTruncated,
      },
      {
        list: "commits",
        unknown: pr.commitsUnknown,
        truncated: pr.commitsTruncated,
      },
    ],
    paused: details.isPaused,
    onRetry: () => void details.refetch(),
  });
  // Whether the header's +/- totals are unreadable: always with no rows to show, and
  // with a partial list wherever the provider sums its totals from those rows.
  const totalsUnknown =
    pr.filesUnknown &&
    (pr.files.length === 0 || TOTALS_FROM_FILES[providerKey]);

  // The header's meta fields, row-major, as label/value pairs for the grid
  // below: an editable field emits its trigger as the label cell and its chips
  // as the value cell (`cells`), a read-only one a static label plus chips.
  // Entity-keyed pickers — labels, assignees, projects, reviewers: each seeds a
  // draft on open, commits it on close against LIVE props, and a keyboard PR
  // switch leaves the popover open; unkeyed, the old draft lands on the new PR.
  // Projects is the exception to the commit clause: its memberships come from a
  // query rather than props, so its close diffs the draft against the set SEEDED
  // at open (or at the first settle after it), never the live one — live items
  // serve only as the item-id lookup for unlinks.
  // Every field prefixes its key: duplicate keys in one children array make React
  // drop the earlier duplicates' unmount, leaking stale rows.
  const metaCells: ReactNode[] = [];
  const checkoutTarget = checkoutTargetName(
    landing?.landsOn ?? null,
    pr.number,
    prNoun,
  );
  const prCheckedOut = landing?.checkedOut === true;
  const planReason =
    checkoutPlan.state === "pending"
      ? CHECKING_BRANCH_REASON
      : (checkoutSessionHold ?? undefined);
  // The per-suggestion Apply, shared by the Conversation thread block and the
  // Files-tab anchors. `stageWhenClean` stages a clean file, like GitHub's
  // "Commit suggestion".
  const suggestionHold = (
    branch: RepoStatus["branch"] | undefined,
    plan: typeof checkoutPlan,
  ) =>
    suggestionBranchHold(
      {
        headRefName: pr.headRefName,
        crossRepository: pr.crossRepository,
        headRepositoryOwner: pr.headRepositoryOwner,
        lens,
      },
      branch,
      plan,
      { noun: prNoun, checkoutOffered: canCheckout && isOpen },
    );
  const suggestionApply: SuggestionApply = {
    branchHold: suggestionHold(repoStatus.data?.branch, checkoutPlan),
    onApply: async (a) => {
      // The hold on screen is as old as the last status poll. The factories'
      // queryFn straight, never fetchQuery: that joins a poll begun before the
      // press, and answers the cached status when its read is cancelled.
      const [status, plan] = await Promise.all([
        repoStatusOptions(repoPath).queryFn(),
        planTarget
          ? prCheckoutPlanOptions(repoPath, planTarget, undefined)
              .queryFn()
              .catch(() => undefined)
          : undefined,
      ]);
      if (
        refuseIfSwitched(
          repoPath,
          "the suggestion wasn't applied",
          "while checking the branch",
        )
      )
        return null;
      // The two reads can fall on either side of a switch.
      const hold =
        plan && !planIsFor(plan, status.branch)
          ? "The checked-out branch just changed. Press Apply again."
          : suggestionHold(
              status.branch,
              checkoutPlanRead(plan, plan === undefined, status.branch),
            );
      const expectedBranch = status.branch.name;
      if (hold !== null || !expectedBranch) {
        // The plan's key is under the status's, so both are read again.
        void queryClient.invalidateQueries({
          queryKey: repoKeys.status(repoPath),
        });
        throw new Error(hold ?? `Check out the ${prNoun} to apply.`);
      }
      // The write waits for the working-tree lock, which a checkout may hold, so
      // it checks this branch again once it has the lock.
      return applySuggestion.mutateAsync({
        ...a,
        expectedBranch,
        stageWhenClean: true,
      });
    },
  };
  if (isOpen && canEditLabels) {
    metaCells.push(
      <LabelsPopover
        key={`labels-${entityKey}`}
        cells
        repoPath={repoPath}
        enabled
        number={shownNumber}
        target="mr"
        labelableId={pr.id}
        labels={pr.labels}
        lens={lens}
        disabledReason={pickerReason}
      />,
    );
  } else if (pr.labels.length > 0) {
    metaCells.push(
      <Fragment key="labels-static">
        <MetaFieldLabel>Labels</MetaFieldLabel>
        <MetaValueCell label="Labels">
          {pr.labels.map((label) => (
            <LabelChip key={label.name} label={label} />
          ))}
        </MetaValueCell>
      </Fragment>,
    );
  }
  // Assignee picker (GitHub + GitLab). A closed/merged PR falls back to
  // read-only chips, like the labels field.
  if (isOpen && canEditAssignees) {
    metaCells.push(
      <AssigneesPopover
        key={`assignees-${entityKey}`}
        cells
        repoPath={repoPath}
        enabled
        value={pr.assignees}
        commitOnClose
        lens={lens}
        disabledReason={pickerReason}
        onChange={(next) => void saveAssignees(next)}
      />,
    );
  } else if (pr.assignees.length > 0) {
    metaCells.push(
      <Fragment key="assignees-static">
        <MetaFieldLabel>Assignees</MetaFieldLabel>
        <MetaValueCell label="Assignees">
          {pr.assignees.map((user) => (
            <UserChip key={user.id} user={user} ghHost={ghHost} />
          ))}
        </MetaValueCell>
      </Fragment>,
    );
  }
  // GitHub Projects membership. Unlike labels/assignees there is no read-only
  // fallback: the picker is the whole field, on any PR state — closed and merged
  // PRs deliberately keep it (boards hold closed items in their Done columns, as
  // the issue side's rows do). `canWrite` is provider availability, not permission.
  if (canWrite) {
    metaCells.push(
      <ProjectsPopover
        key={`projects-${entityKey}`}
        cells
        repoPath={repoPath}
        enabled
        kind="pr"
        number={shownNumber}
        contentId={pr.id}
        lens={lens}
        disabledReason={pickerReason}
        // The provider term of the palette gate is this branch's `canWrite`; the
        // trigger's own hold is the rest, and each component derives that itself.
        // A hold leaves the trigger as it was, so the palette stands down here.
        paletteEnabled={isSelectedPr && hold.interactive}
      />,
    );
    // Field values under the picker, on the same gate: they come from the same
    // boards, so wherever the chips are, the fields belong — and so does the
    // editor's trigger, which this row carries in place of its label.
    metaCells.push(
      <ProjectFieldValues
        key={`project-fields-${entityKey}`}
        cells
        repoPath={repoPath}
        enabled
        kind="pr"
        number={shownNumber}
        lens={lens}
        disabledReason={pickerReason}
        paletteEnabled={isSelectedPr && hold.interactive}
      />,
    );
  }
  // Reviewers (all three providers). A closed/merged PR falls back to read-only
  // chips. Bot requests (e.g. Copilot) are display-only and split out here so the
  // popover's onChange — which emits its `value` as the desired set — can never
  // ride a bot through; they share the value cell as the picker's children.
  if (isOpen && canEditReviewers) {
    metaCells.push(
      <ReviewersPopover
        key={`reviewers-${entityKey}`}
        cells
        repoPath={repoPath}
        number={shownNumber}
        enabled
        value={humanReviewers}
        lens={lens}
        disabledReason={pickerReason}
        onChange={(next) => void saveReviewers(next)}
      >
        {botReviewers.map((user) => (
          <BotReviewerChip key={user.id} user={user} ghHost={ghHost} />
        ))}
        {completedReviewers.map((reviewer) => (
          <CompletedReviewerChip
            key={reviewer.login}
            reviewer={reviewer}
            ghHost={ghHost}
          />
        ))}
      </ReviewersPopover>,
    );
  } else if (pr.reviewers.length > 0 || completedReviewers.length > 0) {
    metaCells.push(
      <Fragment key="reviewers-static">
        <MetaFieldLabel>Reviewers</MetaFieldLabel>
        <MetaValueCell label="Reviewers">
          {humanReviewers
            .filter((h) => !completedLogins.has(h.id))
            .map((user) => {
              const hint = userRefHint(user, humanReviewers);
              return (
                <UserChip
                  key={user.id}
                  user={user}
                  ghHost={ghHost}
                  hint={hint}
                  title={hint ? `${user.label} (${hint})` : undefined}
                />
              );
            })}
          {botReviewers.map((user) => (
            <BotReviewerChip key={user.id} user={user} ghHost={ghHost} />
          ))}
          {completedReviewers.map((reviewer) => (
            <CompletedReviewerChip
              key={reviewer.login}
              reviewer={reviewer}
              ghHost={ghHost}
            />
          ))}
        </MetaValueCell>
      </Fragment>,
    );
  }

  // The header, its strips and the active section's body scroll as one column;
  // only the footer rows below it stay pinned. Every section shares the column,
  // so a section switch never remounts the header.
  const columnContent = (
    <>
      <DegradedListNotice
        noun={`this ${prNoun}`}
        degraded={detailPane === "content-degraded"}
        message={detailNotice}
        onRetry={detailFailed ? () => details.refetch() : undefined}
        className="shrink-0 border-b px-4 py-1.5"
      />
      <header className="@container/pr-header space-y-2 border-b px-4 py-3">
        <DetailTitleRow
          heading={
            <>
              {pr.title}{" "}
              <span className="font-normal text-muted-foreground">
                #{pr.number}
              </span>
            </>
          }
        >
          {isOpen && canCheckout && (
            <PrWorktreeCheckout
              ref={worktreeCheckout}
              repoPath={repoPath}
              number={number}
              lens={lens}
              prNumber={pr.number}
              worktreeBranch={landing?.worktreeBranch ?? null}
              provider={provider}
              prNoun={prNoun}
              staleReason={staleReason}
              planReason={planReason}
              runningReason={checkoutRunning}
              pending={checkoutPending}
              detailsStale={detailsStale}
            >
              {prCheckedOut ? (
                // A status, not an action — no button role and no tab stop.
                // role="img" prunes the icon AND the wording, so the label
                // states the whole thing on its own. The caret stays beside it.
                <span
                  role="img"
                  aria-label={`Checked out — ${repoStatus.data?.branch?.name} is the current branch`}
                  title={`${repoStatus.data?.branch?.name} is the current branch`}
                  className="inline-flex h-6 shrink-0 items-center gap-1 border border-border bg-background pr-2 pl-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground"
                >
                  <CheckCircleIcon className="size-3" aria-hidden />
                  Checked out
                </span>
              ) : (
                <DisabledReasonButton
                  variant="outline"
                  size="xs"
                  disabled={
                    runningCheckout !== undefined ||
                    detailsPlaceholder ||
                    !!offlineHold ||
                    planReason !== undefined
                  }
                  reason={
                    checkoutRunning ?? staleReason ?? offlineHold ?? planReason
                  }
                  onClick={() => void checkoutHead()}
                  title={`Check out ${checkoutTarget} locally`}
                >
                  {checkoutPending ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <GitBranchIcon data-icon="inline-start" />
                  )}
                  Checkout
                </DisabledReasonButton>
              )}
            </PrWorktreeCheckout>
          )}
          {isOpen && canEdit && (
            // A natively-disabled Button swallows its own `title`, so the wait
            // needs the reason prop to reach the viewer at all.
            <DisabledReasonButton
              variant="outline"
              size="xs"
              disabled={detailsPlaceholder}
              reason={staleReason}
              onClick={openEditWithChips}
              title="Edit the title and description"
            >
              <PencilSimpleIcon data-icon="inline-start" />
              Edit
            </DisabledReasonButton>
          )}
          <Button
            variant="outline"
            size="xs"
            onClick={() => openExternalUrl(pr.url)}
            title={
              hostName
                ? `Open this ${prNoun} on ${hostName}`
                : `Open this ${prNoun} in your browser`
            }
            className="cursor-pointer"
          >
            <ArrowSquareOutIcon data-icon="inline-start" />
            {hostName ?? OPEN_IN_BROWSER}
          </Button>
        </DetailTitleRow>
        <JiraRefRow
          repoPath={repoPath}
          sources={[
            { label: "title", text: pr.title },
            { label: "description", text: pr.body },
            { label: "branch name", text: pr.headRefName },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant={pr.state === "OPEN" ? "default" : "secondary"}>
            {pr.isDraft && pr.state === "OPEN"
              ? "Draft"
              : prStateWord(pr.state)}
          </Badge>
          {pr.locked === true && (
            <Badge variant="secondary">
              locked
              {pr.activeLockReason
                ? ` · ${pr.activeLockReason.replace(/_/g, "-")}`
                : ""}
            </Badge>
          )}
          <AuthorAvatar login={pr.author} avatarUrl={pr.authorAvatarUrl} />
          <span>{displayLogin(pr.author)}</span>
          <span>•</span>
          <span className={CONFLICT_BRANCH_CLASS}>{pr.headRefName}</span>
          <span>→</span>
          <span className={CONFLICT_BRANCH_CLASS}>{pr.baseRefName}</span>
          {/* Hidden while `totalsUnknown`; the Files notice explains the gap. */}
          {!totalsUnknown && (
            <DiffStat
              added={pr.additions}
              deleted={pr.deletions}
              className="flex items-center gap-2"
            />
          )}
        </div>
        {/* One label/value grid for every meta field, two pairs wide until the
            PANEL (not the viewport) is too narrow for them — the PR view's width
            tracks its panel, so this is a container query. `minmax(0,…)` lets a
            dense chip cell shrink instead of overflowing the header. */}
        {metaCells.length > 0 ? (
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 text-xs @3xl/pr-header:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
            {metaCells}
          </div>
        ) : null}
        {/* Verdicts ride their own sub-read; without them an assigned reviewer's
            plain chip would read as still pending. Gated on the flag alone:
            GitLab skips the verdicts read when nobody is assigned (so it stays
            false), while on GitHub acted reviewers leave the assigned list, so
            an empty list with unknown verdicts still hides finished reviews. */}
        <DegradedListNotice
          noun="review status"
          degraded={pr.reviewersUnknown}
          message={
            details.isPaused
              ? offlinePendingMessage("review status")
              : "Couldn't fully load review status — reviewers may show without their latest verdicts."
          }
          onRetry={details.isPaused ? undefined : () => void details.refetch()}
          className="px-0 pb-0"
        />
        {/* GitLab-only time-tracking summary; a popover with estimate/add-spent
            while the MR is open, static once closed. */}
        {canTrackTime && (
          <MrTimeTracking
            // Keyed on the MR on screen: its popover holds a typed duration, which
            // must never submit against the MR that replaces it.
            key={`time-${hold.shownKey}`}
            repoPath={repoPath}
            number={shownNumber}
            open={isOpen}
            // The stats and the writes are the shown number's: a hold shuts the
            // portaled popover (out of `inert`'s reach) and refuses its writes,
            // and over another MR's details the reason holds its controls.
            held={hold.holding}
            disabledReason={pickerReason}
          />
        )}
        {/* Bitbucket-only PR-tasks chip — quiet until there are unresolved tasks;
            jumps to the Tasks section. Same usePrTasks query as the section. */}
        {canTasks && (
          <PrTasksChip
            repoPath={repoPath}
            number={shownNumber}
            onView={() => {
              pickSection("conversation");
              tasksJump.arm(hold.shownKey);
              setTasksScrollFor(hold.shownKey);
            }}
          />
        )}
        {/* Stack members, bottom-first — self-hiding for an unstacked PR, so an
            unstacked header is unchanged. Mutually exclusive with the offer
            below it: an offer only exists while this PR is unstacked. */}
        <StackSection
          stack={pr.stack}
          members={pr.stackMembers}
          membersUnknown={pr.membersUnknown}
          detailsPaused={details.isPaused}
          onRetryMembers={() => void details.refetch()}
          currentNumber={shownNumber}
          onSelect={hopToStackMember}
          onDissolve={canDissolveStack ? dissolveStack : undefined}
          dissolving={dissolvePending}
          // `dissolveStack` refuses without push or while the rendered stack is
          // the previous PR's, so hold its control — without the spinner a real
          // write would show. Permission outranks the switch, as on Merge.
          disabled={detailsPlaceholder || writeBlocked || !!offlineHold}
          reason={writeReason ?? staleReason ?? offlineHold}
        />
        {stackOffer && (
          <StackOffer
            ref={offerRef}
            offer={stackOffer}
            rows={offerRows}
            pending={stackWritePending}
            // Read off the same cache entries as `pending`, so a write parked
            // offline says it is waiting rather than running.
            pendingReason={pendingWriteReason(
              stackWritePaused,
              ACT_PENDING_REASON,
            )}
            // The rendered twin of `confirmStackOffer`'s refusals. Permission only
            // enables, so a viewer without push sees the offer held with its reason;
            // the stale arm is unreachable today (no offer exists then).
            disabled={detailsPlaceholder || writeBlocked || !!offlineHold}
            reason={writeReason ?? staleReason ?? offlineHold}
            error={
              stackWriteError ? presentError(stackWriteError).summary : null
            }
            onConfirm={confirmStackOffer}
            onCancel={cancelStackOffer}
          />
        )}
        {/* Sits where the offer would, and only when there is none — plain text in
            flow, so the absence explains itself instead of reading as a dead slot. */}
        {stackOfferNote ? (
          <p className="text-xs text-muted-foreground">{stackOfferNote}</p>
        ) : null}
        {/* Keyed per PR: the rollup latches its auto-open and remembers the
            collapse you chose, and this view swaps PRs without remounting. The
            SETTLED identity, not the live one — `pr` is the previous PR's
            placeholder until fresh details land, and seeding off those would
            auto-expand the new PR from the old one's checks. Nothing settled yet
            gets a per-PR `pending-` key, so the settle still remounts and two
            placeholder PRs never share one. */}
        <ChecksRollup
          key={settledEntityKey ?? `pending-${entityKey}`}
          checks={pr.checks}
          checksUnknown={pr.checksUnknown}
          checksTruncated={pr.checksTruncated}
          detailsPaused={details.isPaused}
          onRetryChecks={() => void details.refetch()}
          repoPath={repoPath}
          provider={providerKey}
          headSha={prHeadSha(pr) ?? null}
          crossRepository={!!pr.crossRepository}
          unmetRequiredContexts={blockedRequirements}
          // Split like the view's own controls: `stale` withdraws the offers, so
          // only a placeholder may set it. A hold, and the one urgent render in
          // which the deferred `number` lags the store's selection, keep them
          // drawn and refuse through `held`; a render gate on that lag flickers.
          stale={detailsPlaceholder}
          held={hold.holding || !isSelectedPr}
        />
        <div className="flex flex-wrap gap-1 pt-1">
          {availableSections.map((s) => (
            <Button
              key={s}
              variant={section === s ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={section === s}
              onClick={() => pickSection(s)}
            >
              {SECTION_LABEL[s](pr)}
            </Button>
          ))}
        </div>
      </header>
      {find.bar}

      <PrMergeabilityBanner
        arm={bannerArm}
        base={pr.baseRefName}
        head={pr.headRefName}
        promotionKind={promotionKind}
        provider={shown}
        forkBlocked={!!pr.crossRepository}
        hasResolveWorktree={resolveWorktree !== null}
        busy={
          resolveMergePending ||
          finishResolvePending ||
          abortResolvePending ||
          detailsPlaceholder
        }
        // Ranked like `busy` above it, then offline; the running write outranks it.
        resolveHeldReason={(() => {
          switch (true) {
            case detailsPlaceholder:
              return staleReason;
            case resolveMergePending:
              return ACT_PENDING_REASON;
            // Neither a finish nor a Discard is Resolve's own write.
            case finishResolvePending:
              return "Finishing the resolution…";
            case abortResolvePending:
              return "Discarding the resolution…";
            default:
              return offlineHold;
          }
        })()}
        conflictFiles={predictedFiles}
        predictedClean={predictedClean}
        forgeUnreachable={forgeUnreachable}
        behindBy={behindBy}
        blockedRequirements={blockedRequirements}
        blockedApprovals={blockedApprovals}
        blockedReason={gitlabBlockedNote}
        pendingOffline={pendingOffline}
        updateBlockedReason={updateBlockedReason}
        // A placeholder holds the update without its spinner, which only real
        // waits draw; a hold leaves it as it was, the frame being inert.
        updateHeldReason={staleReason ?? offlineHold}
        // Busy-shaped, not a reason — the banner supplies its own words for the wait,
        // which now spans GitHub's whole queued update rather than one CLI call.
        updateBusy={
          updateBranchPending ||
          updatingBranch ||
          defaultBranchSettling ||
          rulesSettling
        }
        // The two waits the generic busy wording would misdescribe, so each gets its
        // own arm rather than claiming the pull request is still loading.
        updateAwaitingDefault={defaultBranchSettling}
        updateAwaitingRules={rulesSettling}
        updateSubmitting={updateBranchPending}
        onResolve={() => void runResolve(false)}
        onResolveWithAi={() => void runResolve(true)}
        onDiscard={() => void discardResolve()}
        onRetry={mergeability.retry}
        onUpdateBranch={() => void runUpdateBranch(false)}
        onUpdateWithRebase={() => void runUpdateBranch(true)}
        retryBusy={mergeability.isFetching}
      />

      {/* Same slot as the banner above, and shown whatever section is active: an
          unfinished review is PR state, and the feed no longer carries a row for it.
          GitHub allows one per viewer — the first is the only one. Its number and
          review are both the shown PR's, so a hold keeps it painted; `selected`
          withdraws its palette actions there, since inert can't reach them. */}
      <PendingReviewStrip
        repoPath={repoPath}
        lens={lens}
        number={shownNumber}
        review={threadClaims.pendingReviews[0]}
        prUrl={pr.url}
        remoteLabel={remoteLabel}
        stale={detailsPlaceholder}
        selected={isSelectedPr && hold.interactive}
      />

      {aiEnabled && canComment && section === "review" && (
        <PrReviewPanel
          prKind="remote"
          prRef={String(shownNumber)}
          prNoun={prNoun}
          context={{
            title: pr.title,
            body: pr.body,
            commitSubjects: pr.commits.map((c) => c.headline),
            commitsUnknown: pr.commitsUnknown,
            filesUnknown: pr.filesUnknown,
            repoPath,
            // Scopes the run's per-PR stores (prior reviews, own-comments digest) to
            // the lens this view resolved — a fork's two lenses are different PRs.
            lens,
            // Provider-aware review copy (MR/merge-request noun, markdown flavor).
            provider: provider ?? undefined,
            // Read at the commit the run read; a proven entry usePrDiff cached
            // for that exact target is reused.
            loadDiff: (at, signal) =>
              remoteReviewDiff(repoPath, shownNumber, lens, pr, at, signal),
          }}
          posting={commentPending}
          // The context above is seeded from the rendered PR, so through a switch
          // (the selection hold included, which still paints the PR it left)
          // `stale` holds the run, dismissing a queued one, and every post and
          // saved-review write, without the spinner `posting` shows for a post.
          stale={detailsStale}
          conversationHoldReason={conversationHold.composer}
          // The panel posts its AI review as a comment and passes `asBot: true`,
          // forwarded to the mutation so GitLab attributes it to the review-bot
          // identity (other providers ignore the flag).
          onPost={(body, opts) => {
            const postedFor = entityKey;
            return comment
              .mutateAsync({
                number,
                body,
                author: forge.data?.login ?? "You",
                asBot: opts?.asBot,
              })
              .then(
                () => undefined,
                (e) => {
                  latchIfArchived(postedFor, e);
                  onError(e);
                  throw e; // let the panel skip its success toast / text clear
                },
              );
          }}
        />
      )}

      {section === "conversation" && (
        <>
          {/* Keyed on the painted PR: a new one opens at the top, never at the
              scroll offset the last one was read to. */}
          <ConversationScrollArea
            key={paintedKey}
            ref={jumpRef}
            className={DETAIL_BODY_MIN_CLASS}
          >
            <div ref={find.rootRef} className="space-y-4 p-4">
              <div className="group space-y-1 border-b pb-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    {pr.body.trim() ? (
                      <Markdown
                        refs={mentions.refs}
                        hostedImages={hostedImagesFor(
                          mentions.refs?.repoPath,
                          mentions.ghHost,
                        )}
                      >
                        {pr.body}
                      </Markdown>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        No description provided.
                      </p>
                    )}
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Description actions"
                          className="shrink-0 text-muted-foreground hover:text-foreground data-popup-open:text-foreground"
                        />
                      }
                    >
                      <DotsThreeIcon className="size-4" weight="bold" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-44">
                      <DropdownMenuItem
                        onClick={() => copyText(pr.url, "Link copied")}
                      >
                        Copy link
                      </DropdownMenuItem>
                      {/* Absent, not disabled, while the description belongs to
                          the previous PR or the composer is read-only — the
                          same shape the thread menus take when their `onQuote`
                          is withheld. */}
                      {!quoteHeld && (
                        <DropdownMenuItem onClick={() => quoteReply(pr.body)}>
                          Quote reply
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem
                        onClick={() => copyText(pr.body, "Markdown copied")}
                      >
                        Copy markdown
                      </DropdownMenuItem>
                      {/* Absent for the same reason as Quote reply, and because
                          a disabled item drops pointer events — no hint could
                          reach the viewer to explain it. */}
                      {isOpen && canEdit && !detailsPlaceholder && (
                        <DropdownMenuItem onClick={openEditWithChips}>
                          Edit
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                {canReact && (
                  // The counts are a read and stay; only the toggles hold, and the
                  // bar carries the wait itself (a disabled button swallows `title`).
                  <DescriptionReactions
                    read={reactions}
                    disabled={
                      detailsPlaceholder || conversationHold.reactions !== null
                    }
                    reason={conversationHold.reactions ?? staleReason}
                    held={reactionPickerHeld}
                    onToggle={(content, active) =>
                      toggleReaction(pr.id, content, active)
                    }
                  />
                )}
              </div>
              {/* Bitbucket-only PR tasks checklist, between the description and the
                  threads. Gated on the flag, and lands with the feed below it. */}
              {canTasks && feedReady && (
                <PrTasksSection
                  // Keyed on the selection, so a hold's start shuts its portaled
                  // task menu, which `inert` can't reach; the remount repaints the
                  // same held tasks from cache.
                  key={`tasks-${entityKey}`}
                  repoPath={repoPath}
                  number={shownNumber}
                  // The open-state verb comes off the rendered pr, so another PR's
                  // placeholder would offer Add against a pull request whose own
                  // state hasn't arrived yet.
                  editable={pr.state === "OPEN" && !detailsPlaceholder}
                />
              )}
              {/* The comments and commits ride sub-fetches of the details read that
                  can fail or come back capped; one line names both so the feed's
                  notices don't stack. Mounted in both arms so a Retry that lands
                  the lists hands focus to the notice's wrapper, not `<body>`. */}
              <DegradedListNotice
                noun="comments and commits"
                degraded={feedListsNotice !== null}
                {...(feedListsNotice ?? {})}
                className="px-0 pb-0"
              />
              {feedReady ? (
                <ThreadReplyHoldContext value={conversationHold.composer}>
                  <PrActivityFeed
                    pr={pr}
                    timeline={timeline}
                    references={timelineReferences}
                    stale={detailsPlaceholder}
                    reactions={reactions.data}
                    claims={threadClaims}
                    providerKey={providerKey}
                    suggestionApply={suggestionApply}
                    fileDiffLookup={fileDiffLookup}
                    mentions={mentions}
                    // Hide/Unhide stay visible but disabled through the switch. The
                    // permission reason ranks first — it's the one still true once the
                    // selected pull request is on screen.
                    disabledReason={triageItemReason ?? staleReason}
                    revealThreadId={revealThreadId}
                    setRevealThreadId={setRevealThreadId}
                    revealReviewId={revealReviewId}
                    onReviewRevealed={() => setRevealReviewId(null)}
                    setSection={pickSection}
                    // Drill into the commit via the Commits-tab machinery
                    // (selectedCommitOid → PrCommitDetail).
                    onSelectCommit={(oid) => {
                      setSelectedCommitOid(oid);
                      pickSection("commits");
                    }}
                    canWrite={canWrite}
                    canThreadReply={canThreadReply}
                    canThreadResolve={canThreadResolve}
                    canEditOwnThreadComments={canEditOwnThreadComments}
                    canEditOwnComments={canEditOwnComments}
                    canReact={canReact}
                    onQuote={quoteHeld ? undefined : quoteReply}
                    onThreadReply={(threadId, body) =>
                      threadReply.mutateAsync({ number, lens, threadId, body })
                    }
                    onThreadResolve={(threadId, resolved) =>
                      threadResolve.mutateAsync({
                        number,
                        lens,
                        threadId,
                        resolved,
                      })
                    }
                    pendingThreadWrites={pendingThreadWrites}
                    // All four pair a rendered comment id with `number`, so they're
                    // withheld over a placeholder, and `editHeld` holds an editor
                    // already open then; during a hold the inert frame covers it.
                    onEditThreadComment={
                      detailsPlaceholder ? undefined : saveThreadCommentEdit
                    }
                    onDeleteThreadComment={
                      detailsPlaceholder ? undefined : askDeleteThreadComment
                    }
                    onEditComment={
                      detailsPlaceholder ? undefined : saveCommentEdit
                    }
                    onDeleteComment={
                      detailsPlaceholder ? undefined : askDeleteComment
                    }
                    editHeld={detailsPlaceholder}
                    // Edits hold only on a proven archive: whether a lock refuses edits to
                    // the viewer's own comments is unverified.
                    editHeldReason={
                      archived ? PR_ARCHIVED_READONLY_MESSAGE : null
                    }
                    onHideComment={hideComment}
                    onUnhideComment={unhideComment}
                    onToggleReaction={toggleReaction}
                    // The permission reason ranks above the stale one, as it
                    // does for the menus above.
                    reactionsHeld={
                      detailsPlaceholder ||
                      conversationHold.reactions !== null ||
                      reactionsWait !== null
                    }
                    reactionsReason={
                      conversationHold.reactions ?? staleReason ?? reactionsWait
                    }
                    reactionPickerHeld={reactionPickerHeld}
                  />
                  {/* Residual review threads — those NOT shown inline under a review
                      above: all threads on GitLab/Bitbucket (no reviewId), plus
                      standalone line comments on GitHub. Retitled when reviews claimed
                      threads above so it doesn't read as a duplicate. */}
                  <ReviewThreadsBlock
                    // `undefined` until the read lands, so the block can tell a
                    // first load parked offline from a loaded empty answer.
                    threads={
                      threadClaims.visibleThreads === undefined
                        ? undefined
                        : threadClaims.residualThreads
                    }
                    truncated={reviewThreads.data?.threadsTruncated ?? false}
                    heading={
                      threadClaims.claimedThreadIds.size > 0
                        ? "Other line comments"
                        : "Review comments"
                    }
                    isError={reviewThreads.isError}
                    isPaused={reviewThreads.isPaused}
                    isFetching={reviewThreads.isFetching}
                    onRetry={() => void reviewThreads.refetch()}
                    onQuote={quoteHeld ? undefined : quoteReply}
                    onReply={
                      canThreadReply
                        ? (threadId, body) =>
                            threadReply.mutateAsync({
                              number,
                              lens,
                              threadId,
                              body,
                            })
                        : undefined
                    }
                    onResolve={
                      canThreadResolve
                        ? (threadId, resolved) =>
                            threadResolve.mutateAsync({
                              number,
                              lens,
                              threadId,
                              resolved,
                            })
                        : undefined
                    }
                    pendingWrites={pendingThreadWrites}
                    onEditComment={
                      canEditOwnThreadComments && !detailsPlaceholder
                        ? saveThreadCommentEdit
                        : undefined
                    }
                    onDeleteComment={
                      canEditOwnThreadComments && !detailsPlaceholder
                        ? askDeleteThreadComment
                        : undefined
                    }
                    editHeld={detailsPlaceholder}
                    // Edits hold only on a proven archive: whether a lock refuses edits to
                    // the viewer's own comments is unverified.
                    editHeldReason={
                      archived ? PR_ARCHIVED_READONLY_MESSAGE : null
                    }
                    provider={providerKey}
                    apply={suggestionApply}
                    fileDiffLookup={fileDiffLookup}
                    mentions={mentions}
                    revealThreadId={revealThreadId}
                    onRevealed={() => setRevealThreadId(null)}
                  />
                  {/* What the FEED holds, not what the payload does: the viewer's own
                      pending review and its draft line comments are carried by the notice
                      strip, so counting either here would silence this line over an empty
                      feed. Comments, threads and timeline must have LOADED: an unread one
                      counts zero, and "no activity" is a claim about what was read. */}
                  {threadClaims.renderedReviews.length === 0 &&
                    pr.comments.length === 0 &&
                    !pr.commentsUnknown &&
                    pr.commits.length === 0 &&
                    !pr.commitsUnknown &&
                    timeline.data !== undefined &&
                    timeline.data.length === 0 &&
                    threadClaims.visibleThreads !== undefined &&
                    threadClaims.visibleThreadCount === 0 && (
                      <p className="text-xs text-muted-foreground">
                        No activity yet.
                      </p>
                    )}
                </ThreadReplyHoldContext>
              ) : (
                <ListRowSkeletons
                  rows={3}
                  lines={2}
                  indent={false}
                  name="the conversation"
                />
              )}
            </div>
          </ConversationScrollArea>
          {/* Shown for closed/merged PRs too — GitHub lets you comment (and
              quote-reply) after a PR closes; only reviews are open-only. On GitLab
              the composer shows (the first MR writes), but the GitHub-only Review
              menu stays hidden; Bitbucket has neither, so the bar hides. */}
          {canComment && (
            <CommentComposer
              toastClearance
              ref={composerRef}
              value={compose.value}
              onChange={compose.set}
              onSubmit={submitComment}
              onClear={() => {
                compose.set("");
                endDraftAttachments(attachments.draftKey);
              }}
              attachments={attachments}
              hostedImages={hostedImagesFor(
                mentions.refs?.repoPath,
                mentions.ghHost,
              )}
              submitLabel="Comment"
              ariaLabel="Leave a comment"
              placeholder="Leave a comment…"
              mentions={mentions}
              busy={busy}
              // Every term of `busy` gets words, so a held Submit is never mute —
              // including the switch, where the comment would post against the
              // previously rendered PR.
              reason={composerReason}
              readOnlyReason={conversationHold.composer}
              holdKey={entityKey}
              actions={
                <>
                  {/* The Review control opens the batch submit dialog for every
                      provider (verdict + summary + pending draft comments). GitHub
                      rides `canWrite` via canSubmitReview; GitLab/Bitbucket enable it
                      through the forge flag. */}
                  {isOpen && canSubmitReview && (
                    <DisabledReasonButton
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      // `busy` folds in the placeholder window, where the review
                      // would open against the previously rendered PR;
                      // `composerReason` names whichever term is in flight so the
                      // hold is never mute.
                      reason={composerReason ?? BUSY_HOLD_FALLBACK_REASON}
                      onClick={() => setSubmitOpen(true)}
                      title="Submit a review (verdict, summary, and any pending comments)"
                    >
                      Review…
                    </DisabledReasonButton>
                  )}
                  {isOpen && canApprove && (
                    <>
                      <DisabledReasonButton
                        variant="outline"
                        size="sm"
                        // On an approvals read-error we can't know the viewer's state,
                        // so disable rather than present a confident (possibly wrong)
                        // Approve that would fire the wrong direction on click. The
                        // failed read has no other surface, so it rides `reason` —
                        // hoverable and announced while the button is unavailable.
                        // Every term of `disabled` gets words this way, `busy`'s via
                        // `composerReason`, so the hold is never mute.
                        disabled={
                          busy ||
                          approvals.isPending ||
                          approvals.isError ||
                          approveHeadHold !== null
                        }
                        reason={(() => {
                          switch (true) {
                            case approvals.isError:
                              return "Couldn't load approval state";
                            case busy:
                              return (
                                composerReason ?? BUSY_HOLD_FALLBACK_REASON
                              );
                            case approvals.isPending:
                              return "Checking approval state…";
                            case approveHeadHold !== null:
                              return approveHeadHold;
                            default:
                              return undefined;
                          }
                        })()}
                        // Unknown state is announced as unknown: a failed read
                        // must not claim "not pressed" while the reason says the
                        // state couldn't be loaded.
                        aria-pressed={
                          approvals.isError
                            ? undefined
                            : (approval?.viewerHasApproved ?? false)
                        }
                        onClick={toggleApproval}
                        title={
                          approval?.viewerHasApproved
                            ? "Revoke your approval"
                            : `Approve this ${prNoun}`
                        }
                        className={cn(
                          approval?.viewerHasApproved &&
                            "border-success/40 text-success hover:text-success",
                        )}
                      >
                        <CheckCircleIcon data-icon="inline-start" />
                        {approval?.viewerHasApproved ? "Approved" : "Approve"}
                      </DisabledReasonButton>
                      {approvalNote && (
                        <span
                          className="text-xs text-muted-foreground"
                          title={
                            approval && approval.approvedBy.length > 0
                              ? `Approved by ${approval.approvedBy.join(", ")}`
                              : undefined
                          }
                        >
                          {approvalNote}
                        </span>
                      )}
                    </>
                  )}
                  {isOpen && canRequestChanges && (
                    <DisabledReasonButton
                      variant="outline"
                      size="sm"
                      // Bitbucket: a true toggle. GitLab: one-shot — once requested
                      // the button is the state indicator (the direct undo is
                      // Premium-only), so it stays ENABLED with a no-op handler and
                      // its how-to-clear title reachable. Same disable-on-unknown
                      // posture as the approve toggle: `reason` carries the read
                      // failure nothing else reports, and DisabledReasonButton keeps
                      // the disabled button focusable so that reason is announced
                      // rather than lost. Every term of `disabled` gets words this
                      // way, `busy`'s via `composerReason`.
                      disabled={
                        busy ||
                        approvals.isPending ||
                        approvals.isError ||
                        requestHeldForImages(
                          approval?.viewerRequestedChanges ?? false,
                        ) ||
                        requestHeldForAttaching(
                          approval?.viewerRequestedChanges ?? false,
                        ) ||
                        requestChangesHeadHold !== null
                      }
                      reason={(() => {
                        switch (true) {
                          case approvals.isError:
                            return "Couldn't load review state";
                          case busy:
                            return composerReason ?? BUSY_HOLD_FALLBACK_REASON;
                          case approvals.isPending:
                            return "Checking review state…";
                          case requestHeldForImages(
                            approval?.viewerRequestedChanges ?? false,
                          ):
                            return REQUEST_CHANGES_IMAGES_REASON;
                          case requestHeldForAttaching(
                            approval?.viewerRequestedChanges ?? false,
                          ):
                            return ATTACHING_REASON;
                          case requestChangesHeadHold !== null:
                            return requestChangesHeadHold;
                          default:
                            return undefined;
                        }
                      })()}
                      // Unknown state is announced as unknown (same as approve).
                      aria-pressed={
                        approvals.isError
                          ? undefined
                          : (approval?.viewerRequestedChanges ?? false)
                      }
                      onClick={requestChanges}
                      title={(() => {
                        switch (true) {
                          case approval?.viewerRequestedChanges === true &&
                            canUnrequestChanges:
                            return "Revoke your change request";
                          case approval?.viewerRequestedChanges === true:
                            return "You've requested changes — approve, or remove yourself as a reviewer on GitLab, to clear";
                          case compose.value.trim() !== "" &&
                            conversationHold.composer === null:
                            return "Request changes, posting your draft as a comment";
                          default:
                            return `Request changes on this ${prNoun} (adds you as a reviewer)`;
                        }
                      })()}
                      className={cn(
                        approval?.viewerRequestedChanges &&
                          "border-warning/40 text-warning",
                      )}
                    >
                      <XCircleIcon data-icon="inline-start" />
                      {approval?.viewerRequestedChanges
                        ? "Changes requested"
                        : "Request changes"}
                    </DisabledReasonButton>
                  )}
                </>
              }
            />
          )}
        </>
      )}

      {section === "commits" && (
        // One box for both arms: the drill-in's root fills a flex parent, and
        // the column gives it nothing to fill without this minimum.
        <div className={cn("flex flex-col", DETAIL_BODY_MIN_CLASS)}>
          {(() => {
            // Drill-in: render the selected commit's detail, or the list. A stale
            // oid (e.g. after a refetch dropped the commit) falls back to the list.
            const selectedCommit = selectedCommitOid
              ? pr.commits.find((c) => c.oid === selectedCommitOid)
              : undefined;
            if (selectedCommit) {
              return (
                <PrCommitDetail
                  repoPath={repoPath}
                  // The painted PR's, whose commit this is.
                  number={pr.number}
                  commit={selectedCommit}
                  onBack={() => {
                    commitLanding.leave(selectedCommit.oid);
                    setSelectedCommitOid(null);
                  }}
                  canCommentCommits={canCommentCommits}
                  remoteLabel={remoteLabel}
                  provider={providerKey}
                  workingTree={prCheckedOut}
                  lens={lens}
                />
              );
            }
            // The commits ride a sub-fetch that can fail or come back capped; the
            // notice stays mounted so a Retry that lands hands focus to its wrapper.
            return (
              <>
                <DegradedListNotice
                  noun="commits"
                  degraded={pr.commitsUnknown}
                  {...unknownListNotice({
                    prNoun,
                    list: "commits",
                    truncated: pr.commitsTruncated,
                    paused: details.isPaused,
                    onRetry: () => void details.refetch(),
                  })}
                  className="shrink-0 border-b px-4 py-1.5"
                />
                <CommitsList
                  // A newly painted PR's list opens at its top; focus its
                  // remount drops lands through the `viewFrame` effect.
                  key={paintedKey}
                  commits={pr.commits.map((c) => ({
                    id: c.oid,
                    subject: c.headline,
                    shortSha: c.oid.slice(0, 7),
                    author: c.author,
                    date: c.date,
                  }))}
                  onSelect={setSelectedCommitOid}
                  selectedId={selectedCommitOid}
                  listRef={commitLanding.listRef}
                />
              </>
            );
          })()}
        </div>
      )}

      {section === "files" && (
        <div
          ref={diffRetry.hostRef}
          tabIndex={-1}
          className={cn("flex flex-col", DETAIL_BODY_MIN_CLASS)}
        >
          {/* Pending-review status bar — hidden until a draft exists, and while
              another PR's details are painted: its count, Submit and Discard are
              the shown number's. */}
          {!detailsPlaceholder && (
            <PendingReviewBar
              repoPath={repoPath}
              lens={lens}
              number={shownNumber}
              onSubmit={() => setSubmitOpen(true)}
            />
          )}
          {/* The files ride a sub-fetch of the details read that can fail or come
              back capped. With none loaded the notice takes the pane's place, so
              an empty rail never reads as a PR without changes; it stays mounted
              across both arms, so a Retry that lands hands focus to its wrapper. */}
          <DegradedListNotice
            noun="files"
            degraded={pr.filesUnknown}
            {...unknownListNotice({
              prNoun,
              list: "files",
              truncated: pr.filesTruncated,
              paused: details.isPaused,
              onRetry: () => void details.refetch(),
            })}
            className={
              filesMissing
                ? "flex-1 justify-center px-4"
                : "shrink-0 border-b px-4 py-1.5"
            }
          />
          {diffFailedUnshown && (
            <div className="shrink-0 pb-6">
              <PrDiffFailedNotice
                onRetry={() => void prDiff.refetch()}
                retryRef={diffRetry.retryRef}
              />
            </div>
          )}
          {!filesMissing && (
            <ThreadReplyHoldContext value={conversationHold.composer}>
              <PrFilesPane
                filter={fileFilter}
                binaryPaths={binaryPaths}
                workingTree={prCheckedOut}
                onSelectPath={pickPath}
                fileDiff={fileDiff}
                isPending={prDiff.isPending}
                isError={prDiff.isError}
                isPaused={prDiff.isPaused}
                isFetching={prDiff.isFetching}
                onRetry={() => void prDiff.refetch()}
                failed={diffFailedNoSlot}
                failedRetryRef={diffRetry.retryRef}
                dataIsPlaceholder={prDiff.isPlaceholderData}
                // Revs with no answer, or a diff that is not this head's own
                // (another record's, or an older head's: the revs name the new
                // head), read no files; a failed refetch keeps the answer it had.
                contentRevs={!diffNotOwn ? contentRevs.data : undefined}
                // Settled with no answer (a refused read is never retried), or
                // a target naming no head (the revs read never starts): the
                // pane drops any image pair it kept, never under an older
                // head's text, whose pair it is.
                revsUnavailable={
                  !diffNotOwn &&
                  (!diffTarget?.head ||
                    (contentRevs.isError &&
                      !contentRevs.isFetching &&
                      contentRevs.data === undefined))
                }
                // A first revs read parked offline: the whitespace view falls
                // back to its offline note instead of waiting on it.
                revsPaused={
                  !diffNotOwn &&
                  contentRevs.isPaused &&
                  contentRevs.data === undefined
                }
                // The same threads + handlers/gates the Conversation block uses — one
                // filtered list off the top-level read, not a second fetch, so an
                // unsubmitted GitHub review's drafts stay out of BOTH tabs rather than
                // anchoring here as ordinary Reply/Resolve threads. The app's own drafts
                // arrive separately below, badged. Quoting from a diff card feeds the
                // view-level composer (persists to Conversation).
                threads={threadClaims.visibleThreads}
                // Withheld with the threads: the shown number's drafts, whose
                // cards edit and delete, never anchor on another PR's diff.
                drafts={detailsPlaceholder ? undefined : drafts.data}
                repoPath={repoPath}
                lens={lens}
                number={shownNumber}
                lineWidget={reviewLineWidget}
                onQuote={quoteHeld ? undefined : quoteReply}
                onReply={
                  canThreadReply
                    ? (threadId, body) =>
                        threadReply.mutateAsync({
                          number,
                          lens,
                          threadId,
                          body,
                        })
                    : undefined
                }
                onResolve={
                  canThreadResolve
                    ? (threadId, resolved) =>
                        threadResolve.mutateAsync({
                          number,
                          lens,
                          threadId,
                          resolved,
                        })
                    : undefined
                }
                pendingWrites={pendingThreadWrites}
                onEditComment={
                  canEditOwnThreadComments && !detailsPlaceholder
                    ? saveThreadCommentEdit
                    : undefined
                }
                onDeleteComment={
                  canEditOwnThreadComments && !detailsPlaceholder
                    ? askDeleteThreadComment
                    : undefined
                }
                editHeld={detailsPlaceholder}
                editHeldReason={archived ? PR_ARCHIVED_READONLY_MESSAGE : null}
                provider={providerKey}
                apply={suggestionApply}
                fileDiffLookup={fileDiffLookup}
                mentions={mentions}
                // Pin the file-row Blame at the forge-reported tip: GitHub's capped
                // commits list can end short of it.
                blameRev={prHeadSha(pr)}
              />
            </ThreadReplyHoldContext>
          )}
        </div>
      )}
    </>
  );
  return framed(
    <>
      <div
        ref={columnRef}
        tabIndex={-1}
        className={cn(DETAIL_SCROLL_CLASS, "outline-none")}
      >
        {columnContent}
      </div>

      {/* The open-MR footer hosts Close + Merge alongside the shared Ready /
          Convert-to-draft pair — shown when any is available, each control gated
          individually. */}
      {openFooterShown && (
        <div
          ref={openFooterRef}
          className="flex flex-wrap items-center gap-2 border-t p-3"
        >
          {/* One Ready / Convert-to-draft pair for all three providers: GitLab
              (`glab mr update`) and Bitbucket (PUT `draft`) via `canToggleDraft`;
              GitHub folds in via `canWrite` and routes the same `setDraft` mutation
              through `gh pr ready [--undo]`. Draft → primary Ready (fires the
              ready-review automation); open → a quieter Convert-to-draft. */}
          {draftPairVisible && shownIsDraft === true && (
            <DisabledReasonButton
              variant="outline"
              size="sm"
              disabled={busy || writeBlocked}
              reason={writeReason ?? composerReason}
              onClick={() => void markReadyForReview()}
            >
              Ready for review
            </DisabledReasonButton>
          )}
          {draftPairVisible && shownIsDraft === false && (
            <DisabledReasonButton
              variant="ghost"
              size="sm"
              disabled={busy || writeBlocked}
              reason={writeReason ?? composerReason}
              title={`Turn this ${prNoun} back into a draft`}
              onClick={() => void convertToDraft()}
            >
              Convert to draft
            </DisabledReasonButton>
          )}
          {/* The merge is in the forge's queue, not landed. Same icon + words
              shape as the auto-merge chip below (not color-alone), and it stands
              until the pull request itself leaves OPEN — read behind the same
              placeholder gate as the retraction, so a lagging `details` can't
              blank the chip during a PR switch. */}
          {mergeQueued && isOpenPr && queuedDetailsReady && (
            <span
              className="flex items-center gap-1 text-xs text-info"
              title={
                queuedWarning?.key === queuedKey
                  ? queuedWarning.text
                  : "GitHub accepted the merge but hasn't reported it merged yet"
              }
            >
              <ClockCountdownIcon className="size-3.5 shrink-0" />
              Queued to merge
            </span>
          )}
          {/* Auto-merge armed indicator + cancel (GitLab-only) — sits on the left,
              opposite Close/Merge. Not color-alone: icon + words. */}
          {canAutoMerge && autoMergeArmed && (
            <div className="flex items-center gap-2">
              <span
                className="flex items-center gap-1 text-xs text-info"
                title={
                  mergeState.data?.pipelineStatus
                    ? `Merges when the pipeline passes — pipeline: ${mergeState.data.pipelineStatus}`
                    : "Merges when the pipeline passes"
                }
              >
                <ClockCountdownIcon className="size-3.5 shrink-0" />
                Auto-merge enabled
              </span>
              <DisabledReasonButton
                variant="outline"
                size="sm"
                disabled={busy || writeBlocked}
                reason={writeReason ?? composerReason}
                onClick={() => void doCancelAutoMerge()}
              >
                Cancel auto-merge
              </DisabledReasonButton>
            </div>
          )}
          <span className="flex-1" />
          {canChangeState && (
            // The label swaps while a draft rides along: the action changed
            // meaning, and only the label reaches a viewer before the click.
            <DisabledReasonButton
              variant="outline"
              size="sm"
              ref={closeButtonRef}
              disabled={
                busy || triageBlocked || !!offlineHold || rideHold !== null
              }
              reason={triageReason ?? composerReason ?? offlineHold ?? rideHold}
              onClick={doClose}
              title={
                draftRidesStateChange
                  ? "Closes and posts your draft as a comment"
                  : undefined
              }
            >
              {draftRidesStateChange ? "Close with comment" : "Close"}
            </DisabledReasonButton>
          )}
          {canMerge && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <DisabledReasonButton
                    size="sm"
                    disabled={mergeBlocked}
                    reason={mergeReason}
                    title={mergeReason}
                  />
                }
              >
                <GitMergeIcon data-icon="inline-start" />
                Merge
                <CaretDownIcon data-icon="inline-end" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {/* Branch-rule gating is GitHub branch-protection data, so it
                    never applies to GitLab/Bitbucket. */}
                {PROVIDER_MERGE_STRATEGIES[providerKey].map((s) => {
                  const isGitHub =
                    provider !== "gitlab" &&
                    provider !== "bitbucket" &&
                    // Bitbucket's "fast_forward" isn't a GitHub MergeMethod and
                    // never reaches this arm (bitbucket is excluded above) — the
                    // narrowing also keeps `s` a valid MergeMethod for the checks.
                    s !== "fast_forward";
                  // Repo-level server setting; only an explicit `false` disables
                  // (unknown never gates).
                  const serverDisabled =
                    isGitHub && isServerMergeDisabled(pr, s);
                  const locallyBlocked =
                    isGitHub &&
                    !isMergeMethodAllowed(rulesConfig, pr.baseRefName, s);
                  const blocked = serverDisabled || locallyBlocked;
                  return (
                    <DropdownMenuItem
                      key={s}
                      disabled={blocked}
                      onClick={() => openMergeDialog(s, false)}
                    >
                      {MERGE_LABEL[s]}
                      {serverDisabled
                        ? " — disabled in repository settings"
                        : locallyBlocked && " — blocked by branch rule"}
                    </DropdownMenuItem>
                  );
                })}
                {/* GitLab auto-merge: while the head pipeline is in flight and not
                    already armed, offer merge-when-pipeline-succeeds variants. */}
                {canAutoMerge && pipelineInFlight && !autoMergeArmed && (
                  <>
                    <DropdownMenuSeparator />
                    {(["merge", "squash"] as const).map((s) => (
                      <DropdownMenuItem
                        key={`auto-${s}`}
                        title="Merges when the running pipeline succeeds"
                        onClick={() => openMergeDialog(s, true)}
                      >
                        Auto-merge: {MERGE_LABEL[s]}
                      </DropdownMenuItem>
                    ))}
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      )}

      {/* Bitbucket declined PRs can't be reopened — no API or web affordance, so
          hide it (unlike GitHub/GitLab). */}
      {reopenFooterShown && (
        <div
          ref={reopenFooterRef}
          className="flex items-center gap-2 border-t p-3"
        >
          <span className="flex-1" />
          <DisabledReasonButton
            variant="outline"
            size="sm"
            ref={reopenButtonRef}
            disabled={busy || triageBlocked || rideHold !== null}
            reason={triageReason ?? composerReason ?? rideHold}
            onClick={doReopen}
            title={
              draftRidesStateChange
                ? "Reopens and posts your draft as a comment"
                : undefined
            }
          >
            <ArrowCounterClockwiseIcon data-icon="inline-start" />
            {draftRidesStateChange ? "Reopen with comment" : "Reopen"}
          </DisabledReasonButton>
        </div>
      )}

      <MergePrDialog
        open={mergeOpen && hold.interactive}
        onClose={() => setMergeOpen(false)}
        target={{ kind: "remote", number, host: remoteLabel, prNoun }}
        headRefName={pr.headRefName}
        baseRefName={pr.baseRefName}
        strategyLabel={MERGE_LABEL[mergeStrategy]}
        deleteBranch={{
          checked: deleteBranch,
          onChange: setDeleteBranch,
          headIsDefault,
          blocked: headDeletionBlock,
        }}
        pending={
          (mergeAuto ? armAutoMergePending : mergePending) ||
          mergeRunFor?.key === entityKey
        }
        heldReason={mergeDialogHold}
        onConfirm={confirmMerge}
        // A landed merge unmounts the footer holding the Merge trigger, so the
        // close lands on the framed view itself instead of <body>.
        finalFocus={(popup) =>
          mergeDialogFinalFocus(openFooterRef.current, viewRef.current, popup)
        }
        auto={mergeAuto}
        stackNotice={stackMerge?.notice}
        confirmLabel={stackMerge?.confirmLabel}
        draft={mergeDraft}
        failure={
          mergeFailure !== null && mergeFailure.session === mergeSession
            ? mergeFailure.text
            : undefined
        }
      />

      <EditTitleBodyDialog
        form={edit.form}
        open={edit.open && hold.interactive}
        onOpenChange={(open) => {
          // The dialog stays mounted, so cancel any in-flight generation on close.
          if (!open) prGen.cancel();
          edit.setOpen(open);
        }}
        discardNoun={prNoun}
        title={`Edit ${prNoun}`}
        description={`Updates the title, description, and base branch of #${number} on ${remoteLabel}.`}
        mentions={mentions}
        hostedImages={hostedImagesFor(mentions.refs?.repoPath, mentions.ghHost)}
        onGenerate={aiEnabled ? runGenerate : undefined}
        generating={prGen.generating}
        generateDisabled={editSavingImages}
        attachments={editAttachments}
        belowBody={
          <>
            <BaseBranchField
              value={editBase}
              items={baseItems}
              annotations={branchAnnotations}
              onChange={setEditBase}
              lockedNote={baseLockedNote}
            />
            {canLinkIssues ? (
              <LinkedIssuesField
                repoPath={repoPath}
                lens={lens}
                chips={linkedIssues}
                onToggleKeyword={(n) => {
                  markEditChipsTouched();
                  toggleIssueKeyword(n);
                }}
                onRemove={(n) => {
                  markEditChipsTouched();
                  removeIssue(n);
                }}
                onPick={(n) => {
                  markEditChipsTouched();
                  pickIssue(n);
                }}
                disabled={prGen.generating}
                appliedOn="save"
              />
            ) : canJiraMention ? (
              <LinkedIssuesField
                variant="jira"
                repoPath={repoPath}
                link={jiraLink.data ?? null}
                jiraChips={jiraChips}
                onRemove={(key) => {
                  markEditChipsTouched();
                  removeJiraChip(key);
                }}
                onPick={(key) => {
                  markEditChipsTouched();
                  pickJiraChip(key);
                }}
                disabled={prGen.generating}
                appliedOn="save"
              />
            ) : null}
          </>
        }
        bodyActions={
          !aiEnabled ? undefined : prGen.generating ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={prGen.cancel}
            >
              <XIcon data-icon="inline-start" />
              Cancel
            </Button>
          ) : (
            <DisabledReasonButton
              type="button"
              variant="outline"
              size="xs"
              onClick={runGenerate}
              disabled={editSavingImages || editSaveRunning}
              reason={
                editSavingImages || editSaveRunning ? ACT_PENDING_REASON : null
              }
              title={`Generate the title and description with AI${generateHint}`}
            >
              <SparkleIcon data-icon="inline-start" />
              Generate
            </DisabledReasonButton>
          )
        }
      />

      <DeleteCommentDialog
        commentId={hold.interactive ? deletingCommentId : null}
        onClose={() => setDeletingCommentId(null)}
        pending={writePending("delete-comment")}
        reason={pendingWriteReason(
          writePaused("delete-comment"),
          COMMENT_DELETE_PENDING_REASON,
        )}
        description={`This permanently deletes the comment on ${remoteLabel}. This cannot be undone.`}
        onConfirm={(commentId) => void deleteConversationComment(commentId)}
      />

      <DeleteCommentDialog
        commentId={hold.interactive ? deletingThreadCommentId : null}
        onClose={() => setDeletingThreadCommentId(null)}
        pending={writePending("delete-review-comment")}
        reason={pendingWriteReason(
          writePaused("delete-review-comment"),
          COMMENT_DELETE_PENDING_REASON,
        )}
        description={`This permanently deletes the comment on ${remoteLabel}. This cannot be undone.`}
        onConfirm={(commentId) => void deleteThreadComment(commentId)}
      />

      {/* The batch submit-review dialog (Review control, pending-review bar, palette
          action). Verdict caps ride canWrite for GitHub, forge flags elsewhere.
          Keyed on the entity: it owns verdict/summary/error state that ONLY its own
          onOpenChange resets, so a switch has to remount it — closing it from the
          reset block alone would leave the previous PR's verdict on the next open. */}
      <SubmitReviewDialog
        key={entityKey}
        repoPath={repoPath}
        number={number}
        open={submitOpen && hold.interactive}
        onOpenChange={submitOpenChange}
        caps={{
          canApprove: canWrite || canApprove,
          canRequestChanges: canWrite || canRequestChanges,
        }}
        remoteLabel={remoteLabel}
        prNoun={prNoun}
        lens={lens}
        headHeldReason={submitReviewHeadHold(
          headPending,
          headCold,
          headUnproven,
          prNoun,
        )}
      />

      {/* Palette-triggered "Discard pending review" confirmation (the bar has its
          own inline confirm; this is the keyboard/command-palette entry point). */}
      <ConfirmDialog
        open={discardConfirmOpen && hold.interactive}
        onCancel={() => setDiscardConfirmOpen(false)}
        title="Discard pending review?"
        body={`This deletes all ${draftCount} pending comment${draftCount === 1 ? "" : "s"}. They haven't been posted yet and can't be recovered.`}
        confirmLabel="Discard review"
        confirmVariant="destructive"
        pending={clearingDrafts}
        onConfirm={() => void discardPendingReview()}
      />
    </>,
  );
}

/**
 * The edit dialog's base-branch picker, injected at this call site rather than
 * added to the shared dialog (the issue views reuse it and have no base). Follows
 * the create-PR base picker's composition — an `items` map so the closed trigger
 * shows a label, never a raw value.
 */
function BaseBranchField({
  value,
  items,
  annotations,
  onChange,
  lockedNote,
}: {
  value: string;
  items: Record<string, string>;
  annotations: Record<string, ReactNode>;
  onChange: (value: string) => void;
  /** Why the picker is locked; present ⇒ disabled. Rendered as visible text
   *  beside the control, never a `title` on it — a disabled control fires no
   *  tooltip, so the reason would be unreachable. */
  lockedNote: string | null;
}) {
  return (
    <div className="space-y-2">
      {/* sizeToContent: branch names run long, so the popup sizes to its widest
          option rather than the trigger — same as the create-PR picker. */}
      <SelectControl
        label="Base branch"
        items={items}
        value={value}
        onValueChange={onChange}
        annotations={annotations}
        disabled={lockedNote !== null}
        sizeToContent
      />
      {lockedNote && (
        <p className="flex items-start gap-1 text-xs text-warning">
          <WarningIcon className="mt-px size-3.5 shrink-0" aria-hidden />
          {lockedNote}
        </p>
      )}
    </div>
  );
}

/** GitHub's Copilot review-bot login (the same value the AI-review context maps to
 *  a "GitHub Copilot" display name). Its reviews arrive under this login. */
const COPILOT_LOGIN = "copilot-pull-request-reviewer";

/** A reviewer who has already submitted a verdict, in display shape. */
interface CompletedReviewer {
  login: string;
  label: string;
  isBot: boolean;
  /** The reviewer's avatar URL when the provider supplies one (GitLab/Bitbucket).
   *  Empty for GitHub, where `ForgeUserAvatar` derives it from the login. */
  avatarUrl: string;
  /** Uppercased review state — APPROVED / CHANGES_REQUESTED / COMMENTED. */
  state: string;
}

/**
 * Derives the completed-reviewer chips from a PR's reviews. Keeps only submitted
 * verdicts (APPROVED / CHANGES_REQUESTED / COMMENTED), the latest per author, and
 * drops anyone still in the pending request set (they render as pending instead,
 * so there's never a duplicate). Copilot and `[bot]` logins are flagged as bots.
 */
function deriveCompletedReviewers(
  reviews: PrThreadOut[],
  pending: ForgeUserRef[],
): CompletedReviewer[] {
  const pendingLogins = new Set(pending.map((r) => r.id.toLowerCase()));
  const latestByAuthor = new Map<string, PrThreadOut>();
  for (const review of reviews) {
    const s = review.state.toUpperCase();
    if (s !== "APPROVED" && s !== "CHANGES_REQUESTED" && s !== "COMMENTED") {
      continue;
    }
    if (!review.author || pendingLogins.has(review.author.toLowerCase())) {
      continue;
    }
    const prev = latestByAuthor.get(review.author);
    // Latest verdict wins; a tie or unparseable date keeps the first seen.
    if (!prev || review.date > prev.date) {
      latestByAuthor.set(review.author, review);
    }
  }
  return Array.from(latestByAuthor.values()).map((review) => {
    const login = review.author;
    const isCopilot = login.toLowerCase() === COPILOT_LOGIN;
    const isBot = isCopilot || /\[bot\]$/i.test(login);
    return {
      login,
      label: isCopilot ? "Copilot" : login,
      isBot,
      // GitHub avatars are login-derived; ForgeUserAvatar falls back when empty.
      avatarUrl: "",
      state: review.state.toUpperCase(),
    };
  });
}

/** Icon + tone + accessible word for a completed reviewer's state, so the verdict
 *  never rides on color alone. Tones are token classes; unknown states fall back to
 *  the neutral comment presentation. */
function reviewStatePresentation(state: string): {
  Icon: typeof CheckCircleIcon;
  tone: string;
  word: string;
} {
  if (state === "APPROVED") {
    return { Icon: CheckCircleIcon, tone: "text-success", word: "approved" };
  }
  if (state === "CHANGES_REQUESTED") {
    return {
      Icon: XCircleIcon,
      tone: "text-destructive",
      word: "requested changes",
    };
  }
  return { Icon: ChatCircleIcon, tone: "text-info", word: "commented" };
}

/** Read-only chip for a reviewer who already submitted a verdict: state icon +
 *  avatar (robot glyph for bots) + label, with the state word in title AND
 *  aria-label so meaning never rides on color alone. Non-interactive — completed
 *  reviews are managed on the forge. */
function CompletedReviewerChip({
  reviewer,
  ghHost,
}: {
  reviewer: CompletedReviewer;
  ghHost: string | null;
}) {
  const { Icon, tone, word } = reviewStatePresentation(reviewer.state);
  const name = `${reviewer.label} — ${word}`;
  return (
    <span title={name} aria-label={name} className={USER_CHIP_CLASS}>
      <Icon aria-hidden className={cn("size-3 shrink-0", tone)} />
      {reviewer.isBot ? (
        <RobotIcon aria-hidden className="size-3 shrink-0" />
      ) : (
        <ForgeUserAvatar
          user={{
            id: reviewer.login,
            label: reviewer.label,
            avatarUrl: reviewer.avatarUrl,
            isBot: false,
          }}
          ghHost={ghHost}
          decorative
        />
      )}
      <span className="truncate">{reviewer.label}</span>
    </span>
  );
}

/** Read-only chip for a bot requested reviewer (e.g. Copilot): the human chip idiom
 *  plus a robot glyph, with the accessible name on the whole chip (title +
 *  aria-label). Non-interactive — reviewing bots are managed on the forge. */
function BotReviewerChip({
  user,
  ghHost,
}: {
  user: ForgeUserRef;
  ghHost: string | null;
}) {
  const name = `${user.label} — review requested from a bot, managed on the forge`;
  return (
    <span title={name} aria-label={name} className={USER_CHIP_CLASS}>
      <ForgeUserAvatar user={user} ghHost={ghHost} decorative />
      <span className="truncate">{user.label}</span>
      <RobotIcon aria-hidden className="size-3 shrink-0" />
    </span>
  );
}
