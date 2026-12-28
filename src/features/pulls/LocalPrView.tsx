import { Popover } from "@base-ui/react/popover";
import {
  ArrowCounterClockwiseIcon,
  CaretDownIcon,
  CheckCircleIcon,
  DotsThreeIcon,
  GitMergeIcon,
  InfoIcon,
  PencilSimpleIcon,
  SparkleIcon,
  TagIcon,
  XIcon,
} from "@phosphor-icons/react";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { keepFocusInView } from "@/components/confirm-swap-focus";
import { DetailTitleRow } from "@/components/detail-title-row";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LoadFailed } from "@/components/load-failed";
import { Markdown } from "@/components/markdown/markdown";
import { usePanelPortalContainer } from "@/components/panel-portal";
import { ProviderIcon } from "@/components/provider-icon";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { BranchDiffView } from "@/features/compare/BranchDiffView";
import { CommentComposer } from "@/features/conversations/CommentComposer";
import {
  CommitsList,
  useCommitRowLanding,
} from "@/features/conversations/CommitsList";
import { ConversationScrollArea } from "@/features/conversations/ConversationScrollArea";
import { DeleteCommentDialog } from "@/features/conversations/DeleteCommentDialog";
import {
  EditTitleBodyDialog,
  useEditTitleBody,
  useOwnEditSaveRunning,
} from "@/features/conversations/EditTitleBodyDialog";
import { LocalComment } from "@/features/conversations/LocalComment";
import { failedSinceLastSuccess } from "@/features/conversations/remote-section-state";
import { useCancelOnIdentityChange } from "@/features/conversations/useAiStream";
import { useLocalConversation } from "@/features/conversations/useLocalConversation";
import { useMentionCandidates } from "@/features/conversations/useMentionCandidates";
import { useThreadJumpHotkeys } from "@/features/conversations/useThreadJumpHotkeys";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { useFocusOnControlsSwap } from "@/features/diff/use-hidden-trigger-focus";
import { useFindScope } from "@/features/find/use-find-scope";
import { CommitDetailView } from "@/features/history/CommitDetailView";
import { JiraRefRow } from "@/features/issues/JiraRefRow";
import { PROMOTION_BLOCKS_CHECKOUT } from "@/features/repository/checkout-copy";
import { useStashReapplyRecovery } from "@/features/repository/useStashReapplyRecovery";
import {
  isMergeMethodAllowed,
  isPromotionBranch,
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
import { presentError } from "@/lib/error-summary";
import { focusIsLost } from "@/lib/focus-lost";
import type { MergeStrategy } from "@/lib/git/api";
import {
  AUTOSTASH_WRITES_FAMILY,
  alreadyMergedUnrecordedNote,
  conflictPreviewQueryKey,
  forgeFeatureReady,
  LOCAL_PR_WRITES_KEY,
  type LocalPrUpdateDiscardVars,
  type LocalPrUpdateFinishVars,
  type LocalPrUpdateStartVars,
  localPrHeadTipKey,
  MERGE_LANDED_UNRECORDED_NOTE,
  MERGE_UPDATE_ABORT_FAILED_NOTE,
  MERGE_UPDATE_UNFINISHED_MESSAGE,
  type MergeAutostashVars,
  type MergeRefusal,
  pendingWriteMatching,
  pendingWriteOfKind,
  readLocalPrTipAhead,
  refuseWhileBranchPushes,
  refuseWhilePushRuns,
  repoKeys,
  repoStatusOptions,
  rereadLocalPrPair,
  useBranchDiffFiles,
  useCompareBranches,
  useConflictPreview,
  useDefaultBranch,
  useDiscardLocalPrUpdate,
  useForgeStatus,
  useLocalPrHeadTip,
  useLocalPrTipAhead,
  useMergeLocalPr,
  usePendingLocalPrWrites,
  usePendingRepoWrites,
  useRepoStatus,
  useRereadLocalPrPair,
  useStartLocalPrUpdate,
  useUpdateBranchFrom,
} from "@/lib/git/queries";
import { providerLabel, type RepoStatus } from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useGenerateChordHint } from "@/lib/hotkeys/useGenerateChord";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import { noteWithOrigin, toastErrorFrom } from "@/lib/origin-toast";
import {
  APPROVAL_HOLD_TEXT,
  type ApprovalState,
  approvalLineParts,
  approvalReadsPressed,
  approvalState,
  approveGate,
  approveNeedsReread,
  clearApproval,
  type HeadTip,
  listEndsElsewhere,
  type ShownCommits,
  setApproval,
} from "@/lib/pulls/approval";
import {
  LOCAL_PR_MERGED_REFUSAL,
  type LocalPr,
  type LocalPrActHold,
  localPrActHold,
  localPrActRefusal,
  openPendingUpdate,
  readLocalPrFromDisk,
  UPDATE_UNFINISHED_REASON,
} from "@/lib/pulls/local";
import type { PrSection } from "@/lib/pulls/pr-section";
import {
  LOCAL_PR_RECORD_WRITES_FAMILY,
  LocalPrWriteDeclined,
  localPrKey,
  useLocalPrs,
  useUpdateLocalPr,
} from "@/lib/pulls/queries";
import { useAiEnabled } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useConflictResolve } from "@/lib/stores/conflict-resolve";
import {
  landedIn,
  notifyRepoChanged,
  originNoteFor,
  refuseIfSwitched,
} from "@/lib/stores/notifications";
import { useRepoVisitKey, useRepoVisitReset } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";
import { promotionBlocksCheckout } from "@/lib/stores/worktree-removal";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import { isUnread } from "@/lib/unread-store";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useRetained } from "@/lib/use-retained";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { cn } from "@/lib/utils";
import {
  CONFLICT_BRANCH_CLASS,
  TAKEOVER_BRANCH_CLASS,
} from "./conflict-layout";
import { LinkedIssuesField } from "./LinkedIssuesField";
import { LocalPrLifecycleRow } from "./LocalPrTimeline";
import { MergePrDialog, mergeDialogFinalFocus } from "./MergePrDialog";
import {
  MERGE_LABEL,
  MERGE_METHOD_RULE_REASON,
  type MergeMessagePlan,
  mergeMessageHold,
  mergeMessagesToSend,
  mergeMessageText,
  useMergeMessageDraft,
} from "./merge-message";
import { localMergeStripArm } from "./merge-strip-arm";
import {
  AWAITING_DEFAULT_BRANCH_REASON,
  AWAITING_PROMOTION_RULES_REASON,
  LocalPrMergeStrip,
  type LocalStripResolve,
  type PromotionKind,
  updateOperation,
} from "./PrMergeabilityBanner";
import { PromoteLocalPrDialog } from "./PromoteLocalPrDialog";
import { PrReviewPanel } from "./PrReviewPanel";
import {
  coalesceCommitRuns,
  PushedCommitsRow,
  sortTimeline,
  type TimelineEntry,
} from "./PrTimeline";
import { resolvePrForgeInputs } from "./pr-generate-inputs";
// The copy below is read only inside handlers, never at render (a test that stubs
// this module supplies the component alone).
import {
  DISCARD_UPDATE_CONFIRM,
  discardSettledToast,
  ResolveConflictsView,
  updateConflictsToast,
  updatedToast,
} from "./ResolveConflictsView";
import { localReviewDiff } from "./review-diff";
import { useGeneratePrDescription } from "./useGeneratePrDescription";
import {
  composeBodyWithRefs,
  splitBodyRefBlock,
  useLinkedIssueChips,
} from "./useLinkedIssueChips";

/** The verb a completed merge reports, per strategy. */
const MERGED_VERB: Record<MergeStrategy, string> = {
  merge: "Merged",
  squash: "Squashed and merged",
  rebase: "Rebased and merged",
  fast_forward: "Merged",
};

/** A landed start's toast and its failed-record note, per status: a head already
 *  in its base wrote no commit, so neither may claim one landed. */
const LANDED_COPY: Record<
  "merged" | "already-merged",
  {
    /** Toasts what `repo`'s merge did, naming it once the user has left it. */
    announce: (
      strategy: MergeStrategy,
      head: string,
      base: string,
      repo: string,
    ) => void;
    unrecorded: (head: string, base: string) => string;
  }
> = {
  merged: {
    announce: (strategy, head, base, repo) =>
      toast.success(
        `${MERGED_VERB[strategy]} ${head} into ${base}${landedIn(repo).away}`,
      ),
    unrecorded: () => MERGE_LANDED_UNRECORDED_NOTE,
  },
  "already-merged": {
    announce: (_strategy, head, base, repo) =>
      toast.success(
        `${head} is already part of ${base}, so no commit was written. This pull request is marked merged.`,
        { description: originNoteFor(repo) },
      ),
    unrecorded: alreadyMergedUnrecordedNote,
  },
};

/** How a local merge attempt ended. `merged-unrecorded` left nothing to merge (a merge
 *  landed, or its base held the head) but failed to record; `refused` tried nothing. */
type LocalMergeResult =
  | { outcome: "merged" | "merged-unrecorded" | "paused" | "refused" }
  | { outcome: "failed"; text: string };

/** The local merge dialog's plan, built from the record and the view's comparison:
 *  a head already in its base writes nothing whatever the strategy, rebase writes
 *  no commit of its own, the other strategies one commit worded by the PR. */
function localMergePlanFor(
  pr: LocalPr | undefined,
  strategy: MergeStrategy,
  headInBase: boolean,
): MergeMessagePlan {
  if (pr === undefined) return { state: "loading" };
  if (headInBase)
    return {
      state: "ready",
      defaults: { commits: [], reason: "alreadyMerged" },
    };
  if (strategy !== "merge" && strategy !== "squash")
    return { state: "ready", defaults: { commits: [], reason: "rebase" } };
  return {
    state: "ready",
    defaults: {
      commits: [
        {
          kind: strategy,
          message: { title: pr.title, body: pr.body },
          exact: true,
        },
      ],
      reason: null,
    },
  };
}

/** Tab labels for this view's sections. `files` is undefined until the branch-diff
 *  read lands, and the tab then shows no count rather than a wrong one. */
const SECTION_LABEL: Record<
  PrSection,
  (counts: {
    comments: number;
    commits: number;
    files: number | undefined;
  }) => string
> = {
  conversation: (c) => `Conversation (${c.comments})`,
  commits: (c) => `Commits (${c.commits})`,
  files: (c) => `Files${c.files === undefined ? "" : ` (${c.files})`}`,
  review: () => "Review",
};

/** Merge's reasons, spelled once. Both are the button's tooltip reason; of the two only
 *  MERGE_DIRTY_TREE also renders as the footer's visible line, so the two read the
 *  same string. */
const MERGE_NEEDS_APPROVAL = "Approve the PR before merging";
const MERGE_DIRTY_TREE =
  "Commit or stash your changes before merging into the current branch";
/** A resolve's reasons. The dirty-head sentence is the Rust start's refusal
 *  (DIRTY_HEAD_UPDATE) spelled for the strip and Finish; the preparing one names the
 *  action because it shows on controls that are not that action. */
const RESOLVE_DIRTY_HEAD =
  "Commit or stash your changes to update the current branch";
const UPDATE_PREPARING_REASON = "Preparing to resolve conflicts…";

/** Each refusal's toast once the newcomer's worktree is discarded, and its note when
 *  that discard fails or leaves the worktree. */
const MERGE_REFUSED: Record<
  MergeRefusal,
  { message: string; abortFailed: string }
> = {
  "not-open": {
    message:
      "This pull request is no longer open, so the paused merge was discarded.",
    abortFailed:
      "This pull request is no longer open, and the paused merge couldn't be discarded, so it is still there.",
  },
  merging: {
    message:
      "This pull request already has a paused merge, so the new one was discarded.",
    abortFailed:
      "This pull request already has a paused merge, and the new one couldn't be discarded, so it is still there.",
  },
  updating: {
    message: MERGE_UPDATE_UNFINISHED_MESSAGE,
    abortFailed: MERGE_UPDATE_ABORT_FAILED_NOTE,
  },
};

const APPROVAL_LINE_CLASS: Record<"branch" | "commit", string> = {
  branch: CONFLICT_BRANCH_CLASS,
  commit: "font-mono",
};

/** A record write that changes the approval: `setsApproval` (the value it sets) is what
 *  the Merge and Approve hold reads back from the mutation cache. */
type ApprovalWriteVars = {
  id: string;
  mutate: (pr: LocalPr) => LocalPr;
  setsApproval: boolean;
  check?: () => Promise<boolean>;
};

/** The branch Update branch moves and what it merges, as they were at the press. */
type UpdateTarget = { repo: string; id: string; base: string; head: string };

/** Whether the stored record still takes this update. When it doesn't, the list is re-read
 *  and the refusal said here. A failed read rejects with its own error, after a re-read too:
 *  the look can have taken back the approval on screen. */
async function recordTakesUpdate(
  queryClient: QueryClient,
  target: UpdateTarget,
): Promise<boolean> {
  const relist = () =>
    queryClient
      .invalidateQueries({ queryKey: localPrKey(target.repo) })
      .catch(() => undefined);
  const record = await readLocalPrFromDisk(target.repo, target.id).catch(
    async (e: unknown) => {
      await relist();
      throw e;
    },
  );
  const hold = localPrActHold(record, target);
  if (hold === null) return true;
  await relist();
  toastErrorFrom(target.repo, new Error(localPrActRefusal(hold, "update")));
  return false;
}

const APPROVE_LIST_CHANGED =
  "This pull request's commits changed meanwhile, so it wasn't approved. Check them, then approve.";

/** Whether the base still holds `commit`, so that an empty list hides nothing from the
 *  approval it is pressed for. When it doesn't, when git can't say, or once the user has
 *  left the repository, that is said here. */
async function emptyListStillTrue(
  queryClient: QueryClient,
  { repo, base, head }: { repo: string; base: string; head: string },
  commit: string,
): Promise<boolean> {
  const visit = useUiStore.getState().repoVisit;
  // A refresh under way may have begun before the base moved, so it is started over.
  const refuse = (e: unknown) => {
    void rereadLocalPrPair(queryClient, { repo, base, head }, commit, {
      cancelRefetch: true,
    });
    toastErrorFrom(repo, e);
    return false;
  };
  let ahead: number;
  try {
    ahead = await readLocalPrTipAhead(repo, base, commit);
  } catch (e) {
    return refuse(e);
  }
  const unapproved = `${head} wasn't approved`;
  const when = "before the approval was saved";
  if (refuseIfSwitched(repo, unapproved, when)) return false;
  if (useUiStore.getState().repoVisit !== visit) {
    notifyRepoChanged(repo, unapproved, when);
    return false;
  }
  return ahead === 0 || refuse(new Error(APPROVE_LIST_CHANGED));
}

/** Why the stored record refuses to close: closing makes the cleanup discard an unfinished
 *  conflict resolution, another window's too. A record already closed takes another close. */
function closeHoldOf(
  record: LocalPr,
): Extract<LocalPrActHold, "merging" | "updating"> | null {
  const hold = localPrActHold(record, record);
  return hold === "merging" || hold === "updating" ? hold : null;
}

/** The one approval toggle, rendered in the composer and the footer so the two
 *  mounts cannot drift. */
function ApproveToggle({
  pressed,
  heldReason,
  onToggle,
}: {
  pressed: boolean;
  /** Why the toggle holds; undefined = enabled. */
  heldReason: string | undefined;
  onToggle: () => void;
}) {
  return (
    <DisabledReasonButton
      variant={pressed ? "secondary" : "outline"}
      size="sm"
      aria-pressed={pressed}
      disabled={heldReason !== undefined}
      reason={heldReason}
      onClick={onToggle}
    >
      <CheckCircleIcon data-icon="inline-start" />
      {pressed ? "Approved" : "Approve"}
    </DisabledReasonButton>
  );
}

/** Merge's reason as visible text, on its own full-width line above the buttons: it is
 *  too long for the button row at narrow widths, and the docked footer grows upward,
 *  so Approve and Merge stay under the pointer. */
function MergeReasonLine({ children }: { children: ReactNode }) {
  return (
    <p className="flex basis-full items-start justify-end gap-1.5 text-xs text-muted-foreground">
      <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

export function LocalPrView({
  repoPath,
  id,
}: {
  repoPath: string;
  id: string;
}) {
  const prs = useLocalPrs(repoPath);
  const pr = prs.data?.find((p) => p.id === id);
  const update = useUpdateLocalPr(repoPath);
  // The list key the merge and the update writes re-read before they settle.
  const recordKey = localPrKey(repoPath);
  const merge = useMergeLocalPr(repoPath, recordKey);
  const updateBranchFrom = useUpdateBranchFrom(repoPath);
  // Read from the mutation cache, not the hooks' observers: this view unmounts on a
  // local -> remote -> local hop, and a remount's fresh observers never saw the write.
  const localWrites = usePendingLocalPrWrites(repoPath);
  const runningMerge = pendingWriteOfKind(localWrites, "merge");
  const runningUpdate = pendingWriteOfKind(localWrites, "update-from");
  // The record-store writes, read per PR below: this view outlives a PR switch,
  // and its observers would hold whichever PR is shown next.
  const storeWrites = usePendingRepoWrites(
    LOCAL_PR_RECORD_WRITES_FAMILY,
    repoPath,
  );
  const recovery = useStashReapplyRecovery(repoPath);
  // The recovery's compound, read from the cache for the same remount reason.
  const autostashWrites = usePendingRepoWrites(
    AUTOSTASH_WRITES_FAMILY,
    repoPath,
  );
  const status = useRepoStatus(repoPath);
  const selectedPr = useUiStore((s) => s.selectedPr);
  const pendingPrSection = useUiStore((s) => s.pendingPrSection);
  const setPendingPrSection = useUiStore((s) => s.setPendingPrSection);
  const [section, setSection] = useState<PrSection>("conversation");
  // A section pick is a user action whose state lives here, so it claims the
  // epoch first and a pending continuation yields to it. The automatic
  // corrections below (the pending landing, the fallback) set it silently.
  const pickSection = (next: PrSection) => {
    useUiStore.getState().noteUserInteraction();
    setSection(next);
  };
  // Commits-tab drill-in: the selected commit's hash, or null for the list.
  // Reset when the viewed PR changes (below).
  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(
    null,
  );
  const commitLanding = useCommitRowLanding(
    `${repoPath}\n${id}`,
    section === "commits" && selectedCommitHash === null,
  );
  const aiEnabled = useAiEnabled();
  const portalContainer = usePanelPortalContainer();
  // The sub-tabs the strip renders — every writer of `section` gates on this, so
  // no path can select a tab that isn't there. A local PR has no forge, so the
  // Review tab rides the AI setting alone (no capability axis to consult).
  const availableSections = useMemo<PrSection[]>(
    () =>
      aiEnabled
        ? ["conversation", "commits", "files", "review"]
        : ["conversation", "commits", "files"],
    [aiEnabled],
  );
  // A notification's click-through lands here via a pending hint; switch to the
  // hinted sub-tab once if it's available, then clear the hint either way — an
  // unusable hint must not survive to fire against a later PR. Guarded on this
  // being the *selected* PR so a still-mounted lagging view (deferredPr) can't
  // swallow the hint first.
  useEffect(() => {
    const isSelected = selectedPr?.kind === "local" && selectedPr.id === id;
    if (pendingPrSection !== null && isSelected) {
      if (availableSections.includes(pendingPrSection))
        setSection(pendingPrSection);
      setPendingPrSection(null);
    }
  }, [
    pendingPrSection,
    setPendingPrSection,
    selectedPr,
    id,
    availableSections,
  ]);
  // Availability can drop away under the selection (Hide AI toggled), which
  // would leave a blank body under a strip with no pressed tab — fall back to
  // the tab every PR always has. Layout effect: a passive one paints that empty
  // frame before reconciling.
  useLayoutEffect(() => {
    if (!availableSections.includes(section)) setSection("conversation");
  }, [availableSections, section]);
  const rulesConfig = useEffectiveBranchRules(repoPath);
  const rulesSettling = useEffectiveBranchRulesSettling(repoPath);
  const {
    comment,
    setComment,
    labelInput,
    setLabelInput,
    deletingCommentId,
    setDeletingCommentId,
    composerRef,
    quoteReply,
    addComment,
    editComment,
    deleteComment,
    setCommentHidden,
    addLabel,
    removeLabel,
  } = useLocalConversation(id, pr, async (mutate) => {
    if (pr) await update.mutateAsync({ id: pr.id, mutate });
  });
  const [promoteOpen, setPromoteOpen] = useState(false);
  // Close/Reopen's and the review post's click-time holds, before the cache
  // notification that feeds `updateHold` lands: both writes append a comment, so
  // a second press in that window would post it twice. `updateHold` carries the
  // hold across a PR switch; the object tokens compare-and-clear, so a settle
  // never releases another press's slot. The panel's `post` gates re-entry on
  // `posting`.
  const [statusSavingFor, setStatusSavingFor] = useState<{
    repo: string;
    id: string;
  } | null>(null);
  const [postingReviewFor, setPostingReviewFor] = useState<{
    repo: string;
    id: string;
  } | null>(null);
  // Approve's click slot, the same shape: `updateHold` matches every record
  // write of this PR, so a posted comment would flash Approve held.
  const [approveSavingFor, setApproveSavingFor] = useState<{
    repo: string;
    id: string;
  } | null>(null);
  // Update branch's click slot, held until the strip's reads answer for the moved
  // head: the write settles before its invalidation's refetch lands, so the
  // retained "behind" answer would offer Update branch again in between.
  const [updateSettlingFor, setUpdateSettlingFor] = useState<{
    repo: string;
    id: string;
  } | null>(null);
  // The same hold when Update branch's dirty-tree refusal went to the stash-and-reapply
  // recovery: from the moment its compound runs (`ran`, seen through `recovery.running`,
  // since the recovery runs it unawaited) until the strip's reads answer after it. A
  // prompt that ran nothing, dismissed or refused, leaves it inert. One slot per
  // repository: this view survives a switch between two, and each one's run goes on.
  const [recoveringIn, setRecoveringIn] = useState<
    Record<string, (UpdateTarget & { ran: boolean }) | undefined>
  >({});
  const recoveringFor = recoveringIn[repoPath];
  // The same hold after a conflict resolution moved the head (a clean start, a
  // finish, a discard that had landed): set as the write answers, cleared once the
  // strip's reads answer for the new tip.
  const [resolveSettlingFor, setResolveSettlingFor] = useState<{
    repo: string;
    id: string;
  } | null>(null);
  // Resolve conflicts' click slot: the start holds from the press, before the
  // batched cache notification that feeds `preparing` lands, so a second press in
  // that window starts nothing.
  const [startingFor, setStartingFor] = useState<{
    repo: string;
    id: string;
  } | null>(null);
  const queryClient = useQueryClient();
  const ghStatus = useForgeStatus(repoPath);
  const provider = ghStatus.data?.provider;
  // A local PR's body and comments autolink the forge's references like any other
  // body, and its editors complete them. Local PRs have no lens, so "origin".
  const mentions = useMentionCandidates({ repoPath, lens: "origin", provider });
  // Promote copy names the detected forge. The label spans all three providers;
  // the noun stays two-way because only GitLab calls it a merge request.
  const promoteLabel = providerLabel(provider);
  const promoteNoun = provider === "gitlab" ? "merge request" : "pull request";
  // The chips own the trailing ref block from open to Save, so Save composes them
  // whether or not the field is still shown: a tracker that goes away mid-edit
  // drops no line. `Closes #N` lines survive promotion into the forge PR verbatim.
  const canLinkIssues =
    !!ghStatus.data && forgeFeatureReady(ghStatus.data, "issues");
  const edit = useEditTitleBody({
    onSave: async ({ title, body }) => {
      if (!pr) return;
      const finalBody = composeBodyWithRefs(body, linkedIssues);
      await update.mutateAsync({
        id: pr.id,
        mutate: (cur) => ({ ...cur, title, body: finalBody }),
      });
    },
    item: { key: id, noun: "pull request" },
  });
  // The edit's own save already sent its text: Generate would rewrite it.
  const editSaveRunning = useOwnEditSaveRunning(edit.form);
  // The merge dialog. The strategy outlives the close so its label holds through the
  // close animation. A session is one open request: a failure is kept only for the
  // session it belongs to, so a later settle never writes onto a newer one.
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeStrategy, setMergeStrategy] = useState<MergeStrategy>("merge");
  const [mergeSession, setMergeSession] = useState<object | null>(null);
  const mergeSessionRef = useLatestRef(mergeSession);
  const [mergeFailure, setMergeFailure] = useState<{
    session: object;
    text: string;
  } | null>(null);
  // The confirm's press-to-settle slot: the merge has no duplicate guard, and the
  // mutation-cache read that holds Merge lands a render after the press.
  const [mergeRunFor, setMergeRunFor] = useState<{
    repo: string;
    id: string;
  } | null>(null);
  const comparison = useCompareBranches(
    repoPath,
    pr?.base ?? null,
    pr?.head ?? null,
  );
  // The rows on screen, which a failed refresh leaves standing.
  const listEmpty = comparison.data?.ahead.length === 0;
  // An approval is for one commit, so what it is worth rests on the head's tip alone;
  // the commits list only gates the acts of approving and merging.
  const headTipRead = useLocalPrHeadTip(
    repoPath,
    pr?.base ?? null,
    pr?.head ?? null,
    pr?.status === "open",
  );
  const headTip: HeadTip = headTipRead.data ?? { kind: "checking" };
  const approval: ApprovalState =
    pr === undefined ? { kind: "none" } : approvalState(pr, headTip);
  const approvalPressed = approvalReadsPressed(approval);
  // Held through the read's own retries: a comparison that never answered goes back
  // to pending on each, which would flip every reader between failed and checking.
  const comparisonFailed = failedSinceLastSuccess(comparison);
  const tipCommit = headTip.kind === "at" ? headTip.commit : null;
  // Asked of git only under an empty list, also after a failed refresh: a listed one names
  // the commit it ends in.
  const tipAhead = useLocalPrTipAhead(
    repoPath,
    pr?.base ?? null,
    pr?.head ?? null,
    pr?.status === "open" && listEmpty ? tipCommit : null,
  );
  const tipAheadFailed = failedSinceLastSuccess(tipAhead);
  const shownCommits: ShownCommits = (() => {
    switch (true) {
      // This comparison never runs, and a branch holds its own tip.
      case pr !== undefined && pr.base === pr.head:
        return { kind: "empty", tipInBase: "yes" };
      case comparisonFailed:
        return {
          kind: "failed",
          newest: comparison.data?.ahead[0]?.hash ?? null,
          tipAhead: !tipAheadFailed && (tipAhead.data ?? 0) > 0,
        };
      case comparison.status === "success": {
        const newest = comparison.data.ahead[0]?.hash;
        if (newest !== undefined) return { kind: "listed", newest };
        if (tipAheadFailed) return { kind: "empty", tipInBase: "failed" };
        if (tipAhead.data === undefined)
          return { kind: "empty", tipInBase: "checking" };
        return { kind: "empty", tipInBase: tipAhead.data === 0 ? "yes" : "no" };
      }
      default:
        return { kind: "pending" };
    }
  })();
  // The merge writes no commit only when git says the base holds the tip: an empty list can
  // be older than the tip, so a count that is above zero, unread or failed proves nothing.
  const headInBase =
    listEmpty &&
    shownCommits.kind === "empty" &&
    shownCommits.tipInBase === "yes";
  useRereadLocalPrPair(
    repoPath,
    pr?.base ?? null,
    pr?.head ?? null,
    tipCommit,
    pr?.status === "open" && approveNeedsReread(headTip, shownCommits),
  );
  // The dialog shows its plan until it has faded out, whatever closed it, so the answer is
  // followed only while the dialog and the record, which the count needs, are both open.
  const planHeadInBase = useRetained(
    headInBase,
    mergeOpen && pr?.status === "open",
  );
  const localMergePlan = localMergePlanFor(pr, mergeStrategy, planHeadInBase);
  const mergeDraft = useMergeMessageDraft(localMergePlan);
  // A different PR must never inherit this one's drill-in, half-typed label, or
  // open delete/promote/edit/merge dialogs — a render-time state adjustment, not
  // an effect. The merge session and an open Publish dialog also belong to their
  // checkout's visit: a sibling worktree shows the same record id.
  const resetMerge = () => {
    setMergeOpen(false);
    setMergeSession(null);
    setMergeFailure(null);
    mergeDraft.reset();
  };
  const [lastId, setLastId] = useState(id);
  if (id !== lastId) {
    setLastId(id);
    setSelectedCommitHash(null);
    setLabelInput("");
    setDeletingCommentId(null);
    setPromoteOpen(false);
    edit.setOpen(false);
    resetMerge();
  }
  useRepoVisitReset(repoPath, () => {
    setPromoteOpen(false);
    resetMerge();
  });
  const prGen = useGeneratePrDescription(repoPath);
  // The edit dialog's in-flight generation belongs to the PR it was started on; the
  // cancel is imperative, so it rides an effect rather than the block above.
  useCancelOnIdentityChange(id, prGen.cancel);
  // The generate-commit-message binding's title suffix. The chord itself lives in
  // EditTitleBodyDialog; this is only the label, so a rebinding drives both.
  const generateHint = useGenerateChordHint();

  // Shared chip state machine — enabled only while the edit dialog is open (and
  // the tracker is usable). Local PRs have no lens concept, so read the forge's
  // own issues ("origin"). Body refs are peeled into chips at open (`resetWith`
  // in openEdit), so the body and the chips are never two sources of truth.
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
    lens: "origin",
    enabled: canLinkIssues && edit.open,
    headBranch: pr?.head ?? null,
    commitSubjects: comparison.data?.ahead?.map((c) => c.subject) ?? [],
  });
  const diffFiles = useBranchDiffFiles(
    repoPath,
    pr?.base ?? null,
    pr?.head ?? null,
  );
  // The merge runs in an isolated worktree, so a dirty working tree only blocks
  // it when `base` IS the branch you're currently on (git won't check that ref
  // out into a second worktree while it has uncommitted tracked changes). When
  // base is some other branch, the merge never touches your tree. A head already in
  // its base is exempt: that start writes nothing, and the backend answers it before
  // its clean-tree gate.
  const baseIsCurrent =
    pr !== undefined && status.data?.branch?.name === pr.base;
  const hasTrackedChanges = (status.data?.entries ?? []).some(
    (e) =>
      e.staged !== null || (e.unstaged !== null && e.unstaged !== "untracked"),
  );
  const dirtyBlocks = baseIsCurrent && hasTrackedChanges && !headInBase;
  // The page then shows a commit the approval isn't for, or hides the one it is for.
  const mergeAwaitsList =
    approval.kind === "current" && listEndsElsewhere(headTip, shownCommits);
  const canMerge =
    pr?.status === "open" && approval.kind === "current" && !mergeAwaitsList;

  // A conflict-resolving update (base merged INTO head). Its writes are read from the
  // cache by PR id: this view outlives a PR switch.
  const startUpdate = useStartLocalPrUpdate(repoPath, recordKey);
  const discardUpdate = useDiscardLocalPrUpdate(repoPath, recordKey);
  const gitWrites = usePendingRepoWrites(LOCAL_PR_WRITES_KEY[0], repoPath);
  const activeUpdate = openPendingUpdate(pr);
  const preparing =
    (startingFor?.repo === repoPath && startingFor.id === id) ||
    pendingWriteMatching(
      gitWrites,
      "update-resolve",
      (v: LocalPrUpdateStartVars) => v.id === id,
    ) !== undefined;
  const finishingUpdate =
    pendingWriteMatching(
      gitWrites,
      "finish-update",
      (v: LocalPrUpdateFinishVars) => v.id === id,
    ) !== undefined;
  const discardingUpdate =
    pendingWriteMatching(
      gitWrites,
      "discard-update",
      (v: LocalPrUpdateDiscardVars) => v.id === id,
    ) !== undefined;
  const otherStart =
    pendingWriteOfKind(localWrites, "update-resolve") !== undefined &&
    !preparing;
  // Whether the editor shows, per repo and PR. Decided on the first render that has
  // the record of a PR this view just came to, so an update that already exists
  // opens (restart included) and one that arrives later leaves the strip's resume arm.
  const [updateEditor, setUpdateEditor] = useState<{
    repo: string;
    id: string;
    open: string | null;
  } | null>(null);
  if (
    pr !== undefined &&
    !(updateEditor?.repo === repoPath && updateEditor.id === pr.id)
  ) {
    setUpdateEditor({
      repo: repoPath,
      id: pr.id,
      open: activeUpdate?.worktreeId ?? null,
    });
  }
  const updateTakeover =
    activeUpdate !== undefined &&
    updateEditor?.repo === repoPath &&
    updateEditor.id === pr?.id &&
    updateEditor.open === activeUpdate.worktreeId;
  const mergeTakeover = !!pr?.pendingMerge?.worktreePath;
  // Either paused merge takes the whole view over, footer and strip included.
  const takeover = mergeTakeover || updateTakeover;
  // The takeover and missing-record returns below unmount the merge dialog, so it
  // closes here, above both: otherwise it would come back by itself when the
  // takeover ends or the record returns. A record no longer open closes it too.
  if (mergeOpen && (takeover || pr?.status !== "open")) {
    setMergeOpen(false);
    setMergeSession(null);
    setMergeFailure(null);
    mergeDraft.reset();
  }
  // The takeover and the missing record unmount the Publish dialog too. A record no longer
  // open doesn't close it: a running publish closes the record first and needs its dialog.
  if (promoteOpen && (takeover || pr === undefined)) setPromoteOpen(false);
  const headIsCurrent =
    pr !== undefined && status.data?.branch?.name === pr.head;
  const headDirty = headIsCurrent && hasTrackedChanges;
  // The merge strip's conflict prediction. A read-only merge-tree run, so it runs
  // for every open PR, approved or not, and whatever blocks Merge.
  const conflictPreview = useConflictPreview(
    repoPath,
    pr?.base ?? "",
    pr?.head ?? "",
    pr?.status === "open",
  );
  const defaultBranch = useDefaultBranch(repoPath);

  // Everything from here to the early return feeds a hook argument, so it is
  // declared above that return (a const below it would be in its dead zone).
  const isSelectedPr = selectedPr?.kind === "local" && selectedPr.id === id;
  // A promotion pull request (main → staging) stays permanently behind its base,
  // and "Update branch" would merge the base back INTO the head, inverting the
  // flow. The head IS the default branch (a name comparison: a topology probe
  // false-positives on stacked PRs), or the repo's rules name it a promotion
  // branch. The kind decides the strip's promotion line and withholds the update.
  const promotionKind: PromotionKind = (() => {
    switch (true) {
      case pr !== undefined &&
        !!defaultBranch.data &&
        pr.head === defaultBranch.data:
        return "default";
      case pr !== undefined && isPromotionBranch(rulesConfig, pr.head):
        return "configured";
      default:
        return null;
    }
  })();
  const behindBy = comparison.data?.behind.length;
  // From the pending writes, not `runningUpdate`: that is only the FIRST pending
  // update-from, and the branch switcher runs the same write.
  const thisUpdateSettling =
    updateSettlingFor?.repo === repoPath && updateSettlingFor.id === pr?.id;
  if (recoveringFor && !recoveringFor.ran && recovery.running)
    setRecoveringIn((cur) => ({
      ...cur,
      [repoPath]: { ...recoveringFor, ran: true },
    }));
  const recoverySettling =
    recoveringFor !== undefined &&
    recoveringFor.id === pr?.id &&
    (recoveringFor.ran || recovery.pending);
  // A remounted view's slot and observer start empty, so the compound itself is
  // also matched in the cache: it merges this base into this head, or, naming none,
  // into the branch checked out.
  const recoveryCompoundRunning =
    pr !== undefined &&
    pendingWriteMatching(
      autostashWrites,
      "merge",
      ({ branch, into }: MergeAutostashVars) =>
        branch === pr.base &&
        (into === undefined ? headIsCurrent : into === pr.head),
    ) !== undefined;
  const recoveryRead =
    recoveringFor?.ran && !recovery.pending ? recoveringFor : null;
  const settleRecovery = useEffectEvent(
    (target: NonNullable<typeof recoveringFor>) => {
      void refetchStripReads(target).finally(() =>
        setRecoveringIn((cur) =>
          cur[target.repo] === target
            ? { ...cur, [target.repo]: undefined }
            : cur,
        ),
      );
    },
  );
  useEffect(() => {
    if (recoveryRead) settleRecovery(recoveryRead);
  }, [recoveryRead]);
  // A finish moves this head too, and its reads settle after the record clears.
  const resolveSettling =
    resolveSettlingFor?.repo === repoPath && resolveSettlingFor.id === pr?.id;
  const thisUpdateRunning =
    pr !== undefined &&
    (thisUpdateSettling ||
      recoverySettling ||
      recoveryCompoundRunning ||
      resolveSettling ||
      finishingUpdate ||
      localWrites.some(
        (w) =>
          w.kind === "update-from" && w.head === pr.head && w.base === pr.base,
      ));
  // One reason holds Resolve, Continue and Discard together; while an update is
  // unfinished it carries only holds that block all three, so Discard stays
  // reachable on a dirty tree.
  const resolveHeldReason = (() => {
    switch (true) {
      // While its start runs the start button says "Preparing…" itself, never a
      // later reason; a record that lands meanwhile holds Discard and Continue.
      case preparing:
        return activeUpdate !== undefined ? UPDATE_PREPARING_REASON : undefined;
      case discardingUpdate:
        return "Discarding this update…";
      case finishingUpdate:
        return "Finishing this update…";
      case activeUpdate !== undefined:
        return undefined;
      case runningMerge?.head != null && runningMerge.base != null:
        return `Merging ${runningMerge.head} into ${runningMerge.base}…`;
      case runningMerge !== undefined:
        return "Merging…";
      case thisUpdateRunning:
        return "Updating this branch…";
      case runningUpdate?.head != null && runningUpdate.base != null:
        return `Updating ${runningUpdate.head} from ${runningUpdate.base}…`;
      case runningUpdate !== undefined:
        return "Updating a branch…";
      case otherStart:
        return "Another conflict resolution is being prepared…";
      case recovery.pending:
        return "Another git operation is running.";
      case headDirty:
        return RESOLVE_DIRTY_HEAD;
      default:
        return undefined;
    }
  })();
  const resolveNote =
    pr !== undefined && approvalPressed
      ? `${updateOperation(pr.base, pr.head)}. Finishing clears the approval.`
      : undefined;
  const resolveSlot: LocalStripResolve | null =
    pr === undefined
      ? null
      : {
          unfinished: activeUpdate !== undefined,
          preparing,
          heldReason: resolveHeldReason,
          note: resolveNote,
          onResolve: () =>
            activeUpdate ? openUpdateEditor() : void doStartResolve(),
          onDiscard: () => void doDiscardUpdate(),
        };
  const strip = localMergeStripArm({
    isOpen: pr?.status === "open",
    preview: {
      enabled: pr !== undefined && pr.base !== "" && pr.head !== "",
      isPending: conflictPreview.isPending,
      isError: conflictPreview.isError,
      data: conflictPreview.data,
    },
    comparison: {
      enabled: pr !== undefined && pr.base !== pr.head,
      isPending: comparison.isPending && !comparisonFailed,
      behindBy,
    },
    promotionKind,
    promotionSettling: defaultBranch.isPending || rulesSettling,
    updating: thisUpdateRunning,
    resolve: resolveSlot,
  });
  // PENDING only (neither read is ever disabled): a FAILED read falls open to an
  // ordinary PR instead of holding forever behind a stale "checking…".
  const promotionSettlingReason = (() => {
    switch (true) {
      case !strip.awaitingPromotion:
        return undefined;
      case defaultBranch.isPending:
        return AWAITING_DEFAULT_BRANCH_REASON;
      default:
        return AWAITING_PROMOTION_RULES_REASON;
    }
  })();
  const canStartResolve =
    strip.offerResolve &&
    !preparing &&
    resolveHeldReason === undefined &&
    promotionSettlingReason === undefined &&
    !pr?.pendingMerge?.worktreePath;
  const updateHeldReason = (() => {
    switch (true) {
      case thisUpdateRunning:
        return "Updating this branch…";
      case preparing:
        return UPDATE_PREPARING_REASON;
      case discardingUpdate:
        return "Discarding this update…";
      case activeUpdate !== undefined:
        return UPDATE_UNFINISHED_REASON;
      case runningUpdate?.head != null && runningUpdate.base != null:
        return `Updating ${runningUpdate.head} from ${runningUpdate.base}…`;
      case runningUpdate !== undefined:
        return "Updating a branch…";
      case recovery.pending:
        return "Another git operation is running.";
      default:
        return promotionSettlingReason;
    }
  })();
  const canUpdateBranch = strip.offerUpdate && updateHeldReason === undefined;

  const threadActive =
    isSelectedPr && section === "conversation" && !!pr && !takeover;
  const jumpRef = useThreadJumpHotkeys(threadActive);
  const visitKey = useRepoVisitKey(repoPath);
  const find = useFindScope({
    scopeKey: `${visitKey}:local-pr:${id}`,
    available: threadActive,
    rowPad: "px-4",
    revealInScrollHost: true,
  });
  // The palette's route to the comment box. Every term the composer itself is
  // gated on rides here too: a paused merge takes the whole view over, and the
  // other sub-tabs have no composer.
  useHotkeyAction(
    "focus-comment",
    () => composerRef.current?.focus(),
    threadActive,
  );
  // The strip's Update branch, from the palette: the same refusal as the button.
  useHotkeyAction(
    "pr-update-branch",
    () => void doUpdateBranch(),
    isSelectedPr && pr !== undefined && !takeover && canUpdateBranch,
  );
  // The strip's Resolve conflicts / Continue resolving, from the palette: the same
  // refusals as the buttons.
  useHotkeyAction(
    "pr-resolve-conflicts",
    () => resolveSlot?.onResolve(),
    isSelectedPr &&
      pr !== undefined &&
      !takeover &&
      (canStartResolve ||
        (strip.arm === "resume" && resolveHeldReason === undefined)),
  );
  // Where focus lands when a takeover swaps in or out under it, or one kind
  // for the other: the control that held it unmounts with the view it sat in.
  const viewSinkRef = useRef<HTMLSpanElement>(null);
  useFocusOnControlsSwap(mergeTakeover ? "merge" : updateTakeover, viewSinkRef);
  // What opens the Merge and Publish dialogs. Both leave with the open record,
  // while the action bar around them stays, so the bar can't stand for them.
  const mergeActionsRef = useRef<HTMLDivElement>(null);
  const publishRef = useRef<HTMLButtonElement>(null);
  const dialogOwnerRef = useRef<string | null>(null);
  /** A close whose `opener` is gone lands on this view only while the pull request
   *  the dialog was opened on is still where the user is. Read live: the store
   *  moves before this view re-renders or hides. */
  function dialogFinalFocus(
    opener: HTMLElement | null,
    popup: HTMLElement | null,
  ): boolean {
    const now = useUiStore.getState();
    const stillHere =
      now.repoTab === "pulls" &&
      now.selectedPr?.kind === "local" &&
      dialogOwnerRef.current === `${now.repoPath}\n${now.selectedPr.id}`;
    if (!opener?.isConnected && !stillHere) return false;
    return mergeDialogFinalFocus(opener, viewSinkRef.current, popup);
  }

  // Off while an early return paints instead: no PR, or a takeover, which renders
  // its own view in place of this bar.
  const actionBarRef = useRef<HTMLDivElement>(null);
  useToastClearance(actionBarRef, !!pr && !takeover);
  // Another local PR opens the column and its thread at the top. Change-only,
  // so a mount, a section switch or an `<Activity>` show keeps its place; keyed
  // on the repository too, since worktrees share local records and their ids.
  const columnRef = useRef<HTMLDivElement>(null);
  const columnIdentity = `${repoPath}\n${id}`;
  const columnIdRef = useRef(columnIdentity);
  // Stays above every layout effect here that can scroll the column.
  useLayoutEffect(() => {
    if (columnIdRef.current === columnIdentity) return;
    columnIdRef.current = columnIdentity;
    jumpRef.current?.showTop();
    resetDetailColumn(columnRef.current);
    keepFocusInView(columnRef.current);
    // The thread and the commits list remount for another PR, dropping focus held
    // in them; the sink sits outside the column, so landing there scrolls nothing.
    if (focusIsLost()) viewSinkRef.current?.focus({ preventScroll: true });
  }, [columnIdentity, jumpRef]);
  // The committed render's availability, for a generation's chunks that outlive
  // their render: chips nobody can see would be written on Save. Written in an
  // effect so a discarded render never lands.
  const liveCanLinkIssuesRef = useRef(canLinkIssues);
  useLayoutEffect(() => {
    liveCanLinkIssuesRef.current = canLinkIssues;
  }, [canLinkIssues]);

  // Focus's landing on either side of a takeover, named for where it is. The first child of
  // every root below, so one element outlives the swap between them.
  const viewSink = (
    <span
      ref={viewSinkRef}
      tabIndex={-1}
      role="group"
      aria-label={takeover ? "Conflict editor" : "Pull request"}
      className="sr-only"
    />
  );

  if (!pr) {
    // The same element as the loaded view's root, so it catches the focus of a Retry
    // whatever that finds.
    return (
      <div
        tabIndex={-1}
        data-focus-rescue=""
        className="flex h-full flex-col outline-none"
      >
        {viewSink}
        {isUnread(prs) ? (
          <div className="p-4">
            <LoadFailed
              message="Couldn't load your local pull requests."
              onRetry={() => void prs.refetch()}
            />
          </div>
        ) : (
          <DiffPlaceholder
            message={
              prs.data === undefined
                ? "Loading…"
                : "This local pull request no longer exists"
            }
          />
        )}
      </div>
    );
  }

  const updateHold = pendingWriteMatching(
    storeWrites,
    "update",
    (v: { id: string }) => v.id === pr.id,
  );
  const ownsSlot = (slot: { repo: string; id: string } | null) =>
    slot?.repo === repoPath && slot.id === pr.id;
  // This PR's local merge holds them too: it writes the merged record before it
  // settles, and a status or review write queued behind it would land after.
  const mergingThis =
    runningMerge?.head === pr.head && runningMerge.base === pr.base;
  const statusHeld =
    updateHold !== undefined || mergingThis || ownsSlot(statusSavingFor);
  const reviewPosting =
    updateHold !== undefined || mergingThis || ownsSlot(postingReviewFor);
  // The click slot covers the instant before the cache notice; the cache read keeps the
  // hold across a remount (this view unmounts on a local -> remote -> local hop).
  // This PR's own merge holds it like the status and review writes.
  const approveHeld =
    mergingThis ||
    ownsSlot(approveSavingFor) ||
    pendingWriteMatching(
      storeWrites,
      "update",
      (v: ApprovalWriteVars) =>
        v.id === pr.id && typeof v.setsApproval === "boolean",
    ) !== undefined;
  // The commit a press approves: this render's, never one read at the press, since a
  // commit the user hasn't seen must not be approved.
  const approveAt = approveGate(headTip, shownCommits);
  // Withdrawing waits for no read: only the saving and merging holds stop it.
  const approveHeldReason = (() => {
    switch (true) {
      case approveHeld:
        return "Saving…";
      case approvalPressed || approveAt.kind === "allow":
        return undefined;
      default:
        return APPROVAL_HOLD_TEXT[approveAt.why](pr.head, pr.base);
    }
  })();

  const ahead = comparison.data?.ahead ?? [];

  // AI title+description generation — shared by the Edit dialog's Generate button
  // and its mod+g chord. Verbatim the button's prior onClick body. `pr` is aliased
  // to a narrowed const so the (hoisted) function body sees it as defined.
  const prForGen = pr;
  function runGenerate() {
    // Local PRs have real local branches — the base..head branch-diff path works,
    // and (like create) keeps base GitHub prompt wording (no provider) and
    // proposes no labels. Candidates are pinned here, in the handler.
    const resolveIssues = pinIssueCandidates();
    prGen.generate(
      prForGen.base,
      prForGen.head,
      ahead.map((c) => c.subject),
      (d) => {
        edit.form.setFieldValue("title", d.title);
        edit.form.setFieldValue("body", d.body);
        // Union the model's proposed issue links into the chip cluster (same
        // rules as create — relate-default, dismissed-set, AI sparkle), only
        // while the field is on screen; read live, since it can go mid-stream.
        if (liveCanLinkIssuesRef.current)
          upsertAiIssues({ closes: d.closes, relates: d.relates });
      },
      async (wait) => {
        const { canLinkIssues } = await resolvePrForgeInputs(
          queryClient,
          repoPath,
          wait,
          { withJira: false },
        );
        return {
          availableLabels: [],
          issueCandidates: await resolveIssues(canLinkIssues, wait),
        };
      },
    );
  }
  const fileCount = diffFiles.data?.length;
  // Shared JiraRefRow sources for both header branches (conflict-takeover +
  // normal) so the two can't diverge. Branch name LAST so title/description
  // attribution wins a key that also appears in the branch name.
  const jiraRefSources = [
    { label: "title", text: pr.title },
    { label: "description", text: pr.body },
    { label: "branch name", text: pr.head },
  ];

  async function toggleApprove() {
    if (!pr || approveHeld) return;
    // An absolute value read at click, not a flip of whatever is stored, and not
    // optimistic: Merge's gate must rest on the stored record.
    let mutate: ApprovalWriteVars["mutate"] = clearApproval;
    let hold = null as "not-open" | "moved" | null;
    let check: ApprovalWriteVars["check"];
    if (!approvalPressed) {
      if (approveAt.kind === "held") return;
      const { commit } = approveAt;
      // The commit was shown against these two branches: over a record another window
      // moved to others, it would approve what this page never listed. Unfinished work
      // is no reason to refuse: the merge itself waits for it.
      mutate = (cur) => {
        const now = localPrActHold(cur, pr);
        hold = now === "not-open" || now === "moved" ? now : null;
        return hold === null ? setApproval(cur, commit) : cur;
      };
      // An empty list names no commit, and what the page rests on can be an older answer
      // whose refresh is still running. Asked inside the write, so Approve stays held for it
      // when this view is left and opened again.
      if (headInBase)
        check = () =>
          emptyListStillTrue(
            queryClient,
            { repo: repoPath, base: pr.base, head: pr.head },
            commit,
          );
    }
    const mine = { repo: repoPath, id: pr.id };
    setApproveSavingFor(mine);
    // `setsApproval` names the write as an approval change for the hold's cache read.
    const vars: ApprovalWriteVars = {
      id: pr.id,
      mutate,
      setsApproval: !approvalPressed,
      check,
    };
    try {
      await update.mutateAsync(vars);
      if (hold !== null)
        toastErrorFrom(
          mine.repo,
          new Error(localPrActRefusal(hold, "approve")),
        );
    } catch (e) {
      if (!(e instanceof LocalPrWriteDeclined)) toastErrorFrom(mine.repo, e);
    } finally {
      setApproveSavingFor((cur) => (cur === mine ? null : cur));
    }
  }

  // A typed note rides Close/Reopen rather than being discarded by them.
  const draftRidesStateChange = !!comment.trim();

  /** Close/Reopen, carrying any typed note. The note is appended in the SAME
   *  record mutation as the status flip, so the store can never persist one
   *  without the other; the draft clears only once that write lands, and only if it
   *  is still the note that was sent. A record merged meanwhile is left as it is, and
   *  so is one whose unfinished conflict resolution a close would discard; the draft
   *  then stays. */
  async function setStatus(next: "open" | "closed") {
    // Appending the note makes this non-idempotent, and the mutate callback
    // re-reads the record from disk — so a second click lands after the first
    // note is already stored and would post it twice.
    if (!pr || statusHeld || (next === "closed" && (preparing || activeUpdate)))
      return;
    const note = comment.trim();
    const mine = { repo: repoPath, id: pr.id };
    setStatusSavingFor(mine);
    let hold = null as ReturnType<typeof closeHoldOf>;
    try {
      const written = await update.mutateAsync({
        id: pr.id,
        mutate: (cur) => {
          hold = next === "closed" ? closeHoldOf(cur) : null;
          return cur.status === "merged" || hold !== null
            ? cur
            : {
                ...cur,
                comments: note
                  ? [
                      ...cur.comments,
                      {
                        id: crypto.randomUUID(),
                        body: note,
                        createdAt: new Date().toISOString(),
                      },
                    ]
                  : cur.comments,
                status: next,
                closedAt:
                  next === "closed" ? new Date().toISOString() : undefined,
              };
        },
      });
      if (written.status === "merged") {
        const refusal = next === "closed" ? "close" : "reopen";
        toastErrorFrom(mine.repo, new Error(LOCAL_PR_MERGED_REFUSAL[refusal]));
        return;
      }
      if (hold !== null) {
        toastErrorFrom(mine.repo, new Error(localPrActRefusal(hold, "close")));
        return;
      }
      setComment((prev) => (prev.trim() === note ? "" : prev));
    } catch (e) {
      // Nothing was written, the note included — say so rather than leave a
      // silent no-op behind a button that promised to post it.
      toastError(e);
    } finally {
      setStatusSavingFor((cur) => (cur === mine ? null : cur));
    }
  }

  function openEdit() {
    if (!pr) return;
    // Every open reseeds the form and the chips together (no `attach`, so no
    // draft resumes; a resume would have to skip this reset): with the tracker
    // available the trailing block moves into chips, otherwise the text keeps it
    // and no earlier open's chips remain to be composed on Save.
    if (canLinkIssues) {
      const { text, refs } = splitBodyRefBlock(pr.body, "native");
      edit.openEdit({ title: pr.title, body: text });
      resetLinkedIssues(refs);
    } else {
      edit.openEdit({ title: pr.title, body: pr.body });
      resetLinkedIssues([]);
    }
  }

  /** A Merge menu item: opens the dialog. Reopening the same strategy after a
   *  failed edited merge keeps its rows and failure; any other open starts over. */
  function openMergeDialog(strategy: MergeStrategy) {
    if (!pr || runningMerge || preparing || activeUpdate) return;
    const kept =
      mergeFailure !== null &&
      mergeFailure.session === mergeSession &&
      mergeStrategy === strategy;
    if (!kept) {
      mergeDraft.reset();
      setMergeFailure(null);
      setMergeSession({});
      setMergeStrategy(strategy);
    }
    dialogOwnerRef.current = columnIdentity;
    setMergeOpen(true);
  }

  // Awaited, not per-call callbacks: this view's effects tear down when the
  // selection or the repo tab changes, and react-query drops per-call callbacks
  // once the observer has no listeners, which would lose the outcome's toast.
  // Never throws: every exit reports its outcome, and every toast fires here.
  async function doMerge(
    strategy: MergeStrategy,
    message: string,
    alreadyMergedOnly: boolean,
  ): Promise<LocalMergeResult> {
    // Any local merge in flight refuses another: they share the refs it advances.
    if (!pr || runningMerge || preparing || activeUpdate)
      return { outcome: "refused" };
    if (approval.kind !== "current" || mergeAwaitsList)
      return { outcome: "refused" };
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return { outcome: "refused" };
    }
    // The merge advances base without the network lock, so only a push of
    // base itself holds it.
    const current = status.data?.branch?.name ?? null;
    if (refuseWhileBranchPushes(queryClient, repoPath, pr.base, current))
      return { outcome: "refused" };
    try {
      // The mutation writes the record, and aborts a refused merge's worktree,
      // in the repository the merge ran in: the view can be showing another one
      // by the time git answers.
      const outcome = await merge.mutateAsync({
        id: pr.id,
        base: pr.base,
        head: pr.head,
        message,
        strategy,
        approvedCommit: approval.commit,
        alreadyMergedOnly,
      });
      if (
        (outcome.status === "merged" || outcome.status === "already-merged") &&
        outcome.refused === null
      ) {
        const landed = LANDED_COPY[outcome.status];
        // Nothing is left to merge either way, so a failed record write is never
        // reported as a failed merge, nor as a success.
        if (outcome.recordFailure !== null) {
          toastErrorWithNote(
            outcome.recordFailure.error,
            noteWithOrigin(repoPath, landed.unrecorded(pr.head, pr.base)),
          );
          return { outcome: "merged-unrecorded" };
        }
        landed.announce(strategy, pr.head, pr.base, repoPath);
        return { outcome: "merged" };
      }
      // Conflicts: the merge is paused in an isolated worktree (the user's
      // branch and working tree are untouched), and the mutation recorded it on
      // the PR, so this view swaps to the in-place ResolveConflictsView. A record
      // that closed, gained another window's paused merge, or gained an update
      // meanwhile was kept as it is, and only this merge's worktree is discarded:
      // the resolutions exclude each other.
      if (outcome.refused !== null) {
        const copy = MERGE_REFUSED[outcome.refused];
        const { discard } = outcome;
        if ("error" in discard) {
          toastErrorWithNote(
            discard.error,
            noteWithOrigin(repoPath, copy.abortFailed),
          );
          return { outcome: "failed", text: copy.abortFailed };
        }
        // The just-minted worktree is registered, so a removal always closes its
        // entry: only whether the worktree went decides the words.
        const text = discard.aborted.removed ? copy.message : copy.abortFailed;
        toastErrorFrom(repoPath, new Error(text));
        return { outcome: "failed", text };
      }
      toast.warning(
        `Merge${landedIn(repoPath).away} has conflicts — resolve them to finish`,
      );
      return { outcome: "paused" };
    } catch (e) {
      toastErrorFrom(repoPath, e);
      return { outcome: "failed", text: presentError(e).summary };
    }
  }

  /** The strip's "Update branch" action, also the palette's. Awaited because the
   *  dirty-tree refusal reaches the stash-and-reapply prompt only through this
   *  rejection; dropping it on teardown would withdraw the offer entirely. */
  async function doUpdateBranch() {
    if (!pr || !canUpdateBranch) return;
    /** The checkout's status as last read, never this render's: the update waits. */
    const statusNow = () =>
      queryClient.getQueryData<RepoStatus>(
        repoStatusOptions(repoPath).queryKey,
      );
    /** Whether a promotion or a push holds the update right now, saying which. */
    const blockedNow = () => {
      if (promotionBlocksCheckout(repoPath)) {
        toast.info(PROMOTION_BLOCKS_CHECKOUT);
        return true;
      }
      // An in-place update (head is the current branch) also queues on the
      // network lock behind any push of this checkout, as BranchSwitcher's does.
      // An unread status may be on the head, so it holds too; a detached HEAD
      // updates off that lock.
      const checkout = statusNow();
      const current = checkout?.branch?.name ?? null;
      const mayBeInPlace = checkout === undefined || pr.head === current;
      return (
        refuseWhileBranchPushes(queryClient, repoPath, pr.head, current) ||
        (mayBeInPlace && refuseWhilePushRuns(queryClient, repoPath))
      );
    };
    if (blockedNow()) return;
    const visit = useUiStore.getState().repoVisit;
    /** Away and back is a switch too: the mutation hooks may have taken the other
     *  repository's options last, and keep them once this view is gone. */
    const visitOver = () => useUiStore.getState().repoVisit !== visit;
    const mine = { repo: repoPath, id: pr.id };
    const moved: UpdateTarget = { ...mine, base: pr.base, head: pr.head };
    setUpdateSettlingFor(mine);
    try {
      if (!(await recordTakesUpdate(queryClient, moved))) return;
      // The read gave the user time to switch, and a promotion or a push time to start.
      const unmoved = `${moved.head} wasn't updated`;
      const when = "before the update started";
      if (refuseIfSwitched(mine.repo, unmoved, when)) return;
      if (visitOver()) {
        notifyRepoChanged(mine.repo, unmoved, when);
        return;
      }
      if (blockedNow()) return;
      const outcome = await updateBranchFrom.mutateAsync({
        branch: pr.head,
        base: pr.base,
      });
      toast.success(
        outcome.outcome === "up-to-date"
          ? `${pr.head} is already up to date with ${pr.base}`
          : `Updated ${pr.head} from ${pr.base}`,
      );
      await refetchStripReads(moved);
    } catch (e) {
      // Only an in-place update (head IS the current branch) can be refused
      // over uncommitted changes — the throwaway worktree path is always
      // clean. Anything else toasts.
      if (
        !visitOver() &&
        statusNow()?.branch?.name === pr.head &&
        recovery.handleError(e, {
          operationLabel: "update",
          detail: pr.base,
          reappliedMessage: `Updated from ${pr.base} and reapplied your changes.`,
          plainMessage: `Updated ${pr.head} from ${pr.base}`,
          run: { op: "merge", ref: pr.base, into: pr.head },
          // The prompt can stay open while another window changes the record.
          mayStillRun: () => recordTakesUpdate(queryClient, moved),
        })
      ) {
        setRecoveringIn((cur) => ({
          ...cur,
          [moved.repo]: { ...moved, ran: false },
        }));
        return;
      }
      toastErrorFrom(mine.repo, e);
    } finally {
      setUpdateSettlingFor((cur) => (cur === mine ? null : cur));
    }
  }

  /** Re-reads the strip's prediction and comparison, and the head's tip, for the PR a
   *  write moved, by that PR's keys: the view's observers follow a PR or repo switch,
   *  and an inactive query is only marked stale by the write's invalidation. Joins a
   *  refetch already running rather than cancelling it; a failed read resolves too
   *  and shows as failed. */
  function refetchStripReads(moved: {
    repo: string;
    base: string;
    head: string;
  }) {
    return Promise.all([
      queryClient.refetchQueries(
        {
          queryKey: conflictPreviewQueryKey(moved.repo, moved.base, moved.head),
          exact: true,
          type: "all",
        },
        { cancelRefetch: false },
      ),
      queryClient.refetchQueries(
        {
          queryKey: repoKeys.compare(moved.repo, moved.base, moved.head),
          exact: true,
          type: "all",
        },
        { cancelRefetch: false },
      ),
      queryClient.refetchQueries(
        {
          queryKey: localPrHeadTipKey(moved.repo, moved.base, moved.head),
          exact: true,
          type: "all",
        },
        { cancelRefetch: false },
      ),
    ]);
  }

  /** Holds the strip as `updating` from the moment a resolve moved this head until
   *  its reads answer for the new tip. */
  function settleMovedHead(target: {
    repo: string;
    id: string;
    base: string;
    head: string;
  }) {
    const mine = { repo: target.repo, id: target.id };
    setResolveSettlingFor(mine);
    void refetchStripReads(target).finally(() =>
      setResolveSettlingFor((cur) => (cur === mine ? null : cur)),
    );
  }

  /** Resolve conflicts, from the strip or the palette. The record write and the
   *  list re-read run inside the mutation; the editor opens only for the PR and repo
   *  it started on, and only when the user did nothing else meanwhile. */
  async function doStartResolve() {
    if (!pr || !canStartResolve) return;
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    useUiStore.getState().noteUserInteraction();
    const started = {
      repo: repoPath,
      id: pr.id,
      base: pr.base,
      head: pr.head,
      approvalAtStake: approvalPressed,
    };
    const epoch = useUiStore.getState().interactionEpoch;
    const slot = { repo: started.repo, id: started.id };
    setStartingFor(slot);
    try {
      const result = await startUpdate.mutateAsync({
        id: started.id,
        base: started.base,
        head: started.head,
      });
      const away = landedIn(started.repo).away;
      if (result.status === "updated") {
        settleMovedHead(started);
        toast.success(
          updatedToast(
            started.head,
            started.base,
            started.approvalAtStake && result.approvalCleared,
            away,
          ),
        );
        if (result.recordError)
          toastError(
            new Error(
              `Updated ${started.head} from ${started.base}, but couldn't update the pull request record: ${result.recordError}`,
            ),
          );
        return;
      }
      toast.warning(updateConflictsToast(started.head, started.base, away));
      if (useUiStore.getState().interactionEpoch === epoch)
        setUpdateEditor((cur) =>
          cur?.repo === started.repo && cur.id === started.id
            ? { ...cur, open: result.worktreeId }
            : cur,
        );
    } catch (e) {
      toastErrorFrom(started.repo, e);
    } finally {
      setStartingFor((cur) => (cur === slot ? null : cur));
    }
  }

  /** Continue resolving: reopens the editor over the unfinished update. */
  function openUpdateEditor() {
    if (!pr || !activeUpdate) return;
    useUiStore.getState().noteUserInteraction();
    setUpdateEditor({
      repo: repoPath,
      id: pr.id,
      open: activeUpdate.worktreeId,
    });
  }

  /** Back to PR: leaves the editor; the update and its worktree stay. */
  function closeUpdateEditor() {
    useUiStore.getState().noteUserInteraction();
    setUpdateEditor((cur) => (cur ? { ...cur, open: null } : cur));
  }

  /** The strip's Discard, confirmed. The confirm is repo-scoped: a repository
   *  switch while it is open answers no. */
  async function doDiscardUpdate() {
    if (!pr || !activeUpdate) return;
    const target = {
      ...activeUpdate,
      repo: repoPath,
      id: pr.id,
      head: pr.head,
      approvalAtStake: approvalPressed,
    };
    const moved = { repo: repoPath, id: pr.id, base: pr.base, head: pr.head };
    if (!(await useConfirm.getState().ask(DISCARD_UPDATE_CONFIRM))) return;
    useConflictResolve.getState().retire(target.worktreePath);
    try {
      const result = await discardUpdate.mutateAsync({
        id: target.id,
        head: target.head,
        worktreePath: target.worktreePath,
        worktreeId: target.worktreeId,
        opId: target.opId,
        journalRepo: target.journalRepo,
      });
      if (result.status === "updated") settleMovedHead(moved);
      toast.success(
        discardSettledToast(
          result,
          target.head,
          target.base,
          target.approvalAtStake,
          landedIn(target.repo).away,
        ),
      );
    } catch (e) {
      toastError(e);
    }
  }

  /** The strip's Retry: the comparison too when its read failed, so the behind
   *  clause can return without waiting for an invalidation. */
  function onRetry() {
    void conflictPreview.refetch();
    if (comparison.isError) void comparison.refetch();
  }

  // A paused merge (into the base) or a paused update (base into head) takes over
  // the whole PR view: the work lives in an isolated worktree, and
  // ResolveConflictsView drives its file list, editor and Finish in place of the
  // PR's sections, strip and footer actions. One header serves both.
  if (takeover) {
    return (
      <div className="flex h-full flex-col">
        {viewSink}
        <header className="space-y-2 border-b px-4 py-3">
          <DetailTitleRow heading={pr.title}>
            <Badge variant="secondary" className="capitalize">
              {pr.status}
            </Badge>
          </DetailTitleRow>
          <JiraRefRow repoPath={repoPath} sources={jiraRefSources} />
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {/* Keyed by name: `clipTitleFromText` sets `title` outside React, so a
                reused node would keep the old name's. */}
            <span
              key={`head-${pr.head}`}
              className={TAKEOVER_BRANCH_CLASS}
              onMouseEnter={clipTitleFromText}
            >
              {pr.head}
            </span>
            <span>→</span>
            <span
              key={`base-${pr.base}`}
              className={TAKEOVER_BRANCH_CLASS}
              onMouseEnter={clipTitleFromText}
            >
              {pr.base}
            </span>
            <span>•</span>
            <span>
              local · <RelativeTime date={pr.createdAt} />
            </span>
          </div>
        </header>
        <ResolveConflictsView
          repoPath={repoPath}
          pr={pr}
          mode={mergeTakeover ? "merge" : "update"}
          approvalAtStake={approvalPressed}
          finishHeldReason={
            !mergeTakeover && headDirty ? RESOLVE_DIRTY_HEAD : undefined
          }
          onBack={mergeTakeover ? undefined : closeUpdateEditor}
          onHeadMoved={settleMovedHead}
        />
      </div>
    );
  }

  // The Merge control's state. `disabled`/`reason` land on the rendered
  // DisabledReasonButton, never the trigger — its own inner useButton swallows
  // activation while blocked, which is what actually keeps the menu shut.
  // A local merge advances refs every local PR shares (and touches the working tree
  // when its base is the current branch), so any running local merge holds this
  // PR's Merge too — only the wording is scoped, naming that merge.
  // `canMerge` reads the stored record, so an approval change still saving holds
  // Merge too: a withdrawal in flight must not leave the PR mergeable.
  const mergeBlocked =
    !canMerge ||
    runningMerge !== undefined ||
    dirtyBlocks ||
    approveHeld ||
    preparing ||
    activeUpdate !== undefined;
  // The menu items gate the method only at the pick; a rule that lands or changes
  // while the dialog is open must still hold its confirm. The local menu never
  // offers "fast_forward", which no branch rule names.
  const methodBlocked =
    mergeStrategy !== "fast_forward" &&
    !isMergeMethodAllowed(rulesConfig, pr.base, mergeStrategy);
  const approvalLine = approvalLineParts(approval, pr.head);
  const approvalLineText =
    approvalLine?.map((part) => part.text).join("") ?? null;
  // Null while the approval opens Merge. A tip that is missing or unreadable outranks
  // asking for an approval, which is held then; one still being checked doesn't.
  const approvalReason = (() => {
    switch (true) {
      case mergeAwaitsList:
        return APPROVAL_HOLD_TEXT.checking(pr.head, pr.base);
      case approval.kind === "current":
        return null;
      case headTip.kind === "failed" || headTip.kind === "missing":
        return APPROVAL_HOLD_TEXT[
          headTip.kind === "failed" ? "tip-failed" : "missing"
        ](pr.head, pr.base);
      case approval.kind === "none":
        return MERGE_NEEDS_APPROVAL;
      default:
        return (
          approvalLineText ?? APPROVAL_HOLD_TEXT.checking(pr.head, pr.base)
        );
    }
  })();
  // This same string doubles as the hover title while nothing blocks. The
  // active merge outranks `dirtyBlocks`: a merge already in flight can't be
  // unblocked by committing or stashing, so a dirty tree that shows up mid-merge
  // must not override "Merging…" with a remedy that doesn't apply.
  // A resolve preparing or unfinished outranks approval: approving wouldn't unblock it.
  // A merge in flight outranks approval too, which can't stop it. An approval change
  // still saving outranks the stored record's verdict on it.
  const mergeReason = (() => {
    switch (true) {
      case preparing:
        return UPDATE_PREPARING_REASON;
      case activeUpdate !== undefined:
        return UPDATE_UNFINISHED_REASON;
      case runningMerge?.head === pr.head && runningMerge.base === pr.base:
        return "Merging…";
      case runningMerge?.head != null && runningMerge.base != null:
        return `Merging ${runningMerge.head} into ${runningMerge.base}…`;
      case runningMerge !== undefined:
        return "Merging…";
      case approveHeld:
        return "Saving…";
      case approvalReason !== null:
        return approvalReason;
      case dirtyBlocks:
        return MERGE_DIRTY_TREE;
      default:
        return `Merge ${pr.head} into ${pr.base}`;
    }
  })();

  /** The merge dialog's confirm. Every hold the dialog shows is re-checked here, at
   *  the press, and a failure is kept only for the session that started it. */
  async function confirmLocalMerge() {
    if (!pr || !mergeOpen) return;
    if (ownsSlot(mergeRunFor)) return;
    if (mergeBlocked) return;
    if (methodBlocked) return;
    if (mergeMessageHold(mergeDraft.rows, mergeDraft.plan) !== null) return;
    const { squashMessage, mergeMessage } = mergeMessagesToSend(
      mergeDraft.rows,
      mergeDraft.plan,
    );
    const custom = squashMessage ?? mergeMessage;
    const edited = custom !== undefined;
    // What the dialog says at this press: the base can move back before git is asked.
    const { plan } = mergeDraft;
    const alreadyMergedOnly =
      plan.state === "ready" && plan.defaults.reason === "alreadyMerged";
    const session = mergeSession;
    setMergeFailure(null);
    // An untouched message is the one local merges have always written.
    let text = pr.body.trim() ? `${pr.title}\n\n${pr.body}` : pr.title;
    if (custom !== undefined) text = mergeMessageText(custom);
    const mine = { repo: repoPath, id: pr.id };
    setMergeRunFor(mine);
    let result: LocalMergeResult;
    try {
      result = await doMerge(mergeStrategy, text, alreadyMergedOnly);
    } finally {
      setMergeRunFor((cur) => (cur === mine ? null : cur));
    }
    const live = session !== null && session === mergeSessionRef.current;
    switch (result.outcome) {
      case "refused":
        // Nothing was attempted: the user retries from where they are.
        return;
      case "failed":
        // An edit is kept to retry with. A merge refused because it would write a commit
        // after all has the ordinary plan to show next.
        if (edited || alreadyMergedOnly) {
          if (live) setMergeFailure({ session, text: result.text });
          return;
        }
        if (live) setMergeOpen(false);
        return;
      default:
        if (live) setMergeOpen(false);
    }
  }

  // Close and Publish both end the open PR, so an update preparing or unfinished
  // holds them; its Discard sits in the strip above.
  const resolveBlocksClose = preparing || activeUpdate !== undefined;
  const closeReason = (() => {
    switch (true) {
      case statusHeld:
        return "Saving…";
      case preparing:
        return UPDATE_PREPARING_REASON;
      default:
        return UPDATE_UNFINISHED_REASON;
    }
  })();

  // The header, the merge strip and the active section's body scroll as one
  // column; only the action bar below it stays pinned. Every section shares the
  // column, so a section switch never remounts the header.
  const columnContent = (
    <>
      <header className="space-y-2 border-b px-4 py-3">
        <DetailTitleRow heading={pr.title}>
          {pr.status === "open" && (
            <Button
              variant="outline"
              size="xs"
              onClick={openEdit}
              title="Edit the title and description"
            >
              <PencilSimpleIcon data-icon="inline-start" />
              Edit
            </Button>
          )}
          <Badge
            variant={pr.status === "open" ? "default" : "secondary"}
            className="capitalize"
          >
            {pr.status}
          </Badge>
          {approvalPressed && pr.status === "open" && (
            <Badge variant="secondary">approved</Badge>
          )}
          {pr.archived && <Badge variant="secondary">archived</Badge>}
        </DetailTitleRow>
        <JiraRefRow repoPath={repoPath} sources={jiraRefSources} />
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className={CONFLICT_BRANCH_CLASS}>{pr.head}</span>
          <span>→</span>
          <span className={CONFLICT_BRANCH_CLASS}>{pr.base}</span>
          <span>•</span>
          <span>
            local · <RelativeTime date={pr.createdAt} />
          </span>
        </div>
        {(pr.labels.length > 0 || pr.status === "open") && (
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Trigger first, so it never shifts as chips come and go. */}
            {pr.status === "open" && (
              <Popover.Root>
                <Popover.Trigger
                  render={
                    <Button variant="ghost" size="xs" aria-label="Add label" />
                  }
                >
                  <TagIcon data-icon="inline-start" />
                  Labels
                </Popover.Trigger>
                <Popover.Portal container={portalContainer}>
                  <Popover.Positioner
                    align="start"
                    sideOffset={4}
                    className="isolate z-50"
                  >
                    <Popover.Popup className="w-60 rounded-none bg-popover p-2 text-popover-foreground shadow-md ring-1 ring-foreground/10">
                      <p className="px-1 pb-1.5 text-xs font-medium">
                        Add label
                      </p>
                      <div className="flex gap-2 px-1">
                        <Input
                          value={labelInput}
                          onChange={(e) => setLabelInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              addLabel();
                            }
                          }}
                          placeholder="e.g. bug, refactor"
                          className="h-7 flex-1"
                          autoComplete="off"
                        />
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!labelInput.trim()}
                          onClick={addLabel}
                        >
                          Add
                        </Button>
                      </div>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>
            )}
            {pr.labels.map((label) => (
              <span
                key={label}
                className="flex items-center gap-1 border px-1.5 py-0.5 text-[11px]"
              >
                {label}
                {pr.status === "open" && (
                  <button
                    type="button"
                    aria-label={`Remove label ${label}`}
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => removeLabel(label)}
                  >
                    <XIcon className="size-3" />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        <div className="flex flex-wrap gap-1 pt-1">
          {availableSections.map((s) => (
            <Button
              key={s}
              variant={section === s ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={section === s}
              onClick={() => pickSection(s)}
            >
              {SECTION_LABEL[s]({
                comments: pr.comments.length,
                commits: ahead.length,
                files: fileCount,
              })}
            </Button>
          ))}
        </div>
      </header>
      {find.bar}

      <LocalPrMergeStrip
        arm={strip.arm}
        base={pr.base}
        head={pr.head}
        promotionKind={promotionKind}
        behindBy={behindBy ?? 0}
        conflictFiles={
          conflictPreview.data?.status === "conflict"
            ? conflictPreview.data.conflicts
            : []
        }
        approved={approvalPressed}
        offerUpdate={strip.offerUpdate}
        offerResolve={strip.offerResolve}
        updateHeldReason={updateHeldReason}
        promotionSettlingReason={promotionSettlingReason}
        onUpdateBranch={() => void doUpdateBranch()}
        onRetry={onRetry}
        retryBusy={conflictPreview.isFetching}
        resolve={resolveSlot}
      />

      {aiEnabled && section === "review" && (
        <PrReviewPanel
          prKind="local"
          prRef={id}
          context={{
            title: pr.title,
            body: pr.body,
            commitSubjects: ahead.map((c) => c.subject),
            repoPath,
            // A local PR has no forge lens; "origin" keeps its per-PR review stores
            // on the keys they used before the lens dimension existed.
            lens: "origin",
            localRefs: { base: pr.base, head: pr.head },
            loadDiff: (at, signal) =>
              localReviewDiff(
                repoPath,
                { base: pr.base, head: pr.head },
                at,
                signal,
              ),
          }}
          posting={reviewPosting}
          // The body arrives pre-branded from the panel; stamp the synthetic
          // author so it renders as a GitDesktop-posted review, not authorless.
          // `opts` (asBot) is a remote-forge concern — ignored for local PRs.
          onPost={async (body) => {
            const mine = { repo: repoPath, id: pr.id };
            setPostingReviewFor(mine);
            try {
              await update.mutateAsync({
                id: pr.id,
                mutate: (cur) => ({
                  ...cur,
                  comments: [
                    ...cur.comments,
                    {
                      id: crypto.randomUUID(),
                      body,
                      author: "GitDesktop",
                      createdAt: new Date().toISOString(),
                    },
                  ],
                }),
              });
            } catch (e) {
              toastError(e);
              throw e; // let the panel skip its success toast / text clear
            } finally {
              setPostingReviewFor((cur) => (cur === mine ? null : cur));
            }
          }}
        />
      )}

      {section === "conversation" && (
        <>
          {/* Keyed on the id alone: a remount on a repository switch would drop
              an open comment edit of the same pull request. */}
          <ConversationScrollArea
            key={id}
            ref={jumpRef}
            className={DETAIL_BODY_MIN_CLASS}
          >
            <div ref={find.rootRef} className="space-y-4 p-4">
              <div className="group flex items-start justify-between gap-2 border-b pb-3">
                <div className="min-w-0 flex-1">
                  {pr.body.trim() ? (
                    <Markdown refs={mentions.refs}>{pr.body}</Markdown>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      No description.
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
                    <DropdownMenuItem onClick={() => quoteReply(pr.body)}>
                      Quote reply
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => copyText(pr.body, "Markdown copied")}
                    >
                      Copy markdown
                    </DropdownMenuItem>
                    {pr.status === "open" && (
                      <DropdownMenuItem onClick={openEdit}>
                        Edit
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              {/* The merged activity feed: the created lifecycle marker +
                  commits + comments + a merged/closed marker, date-sorted
                  oldest→newest (matching the remote PR timeline). Each source
                  maps to a {date, sortKey, node} entry — comments keep every
                  callback they had before (they're relocated, not rewritten);
                  commits ride as bare markers that coalesce into a grouped
                  "pushed N commits" row. There's always a created row, so the
                  feed is never empty. */}
              {(() => {
                const entries: TimelineEntry[] = [];

                // Created — always present (there's always a createdAt).
                entries.push({
                  date: pr.createdAt,
                  sortKey: 0,
                  node: (
                    <LocalPrLifecycleRow
                      key="lifecycle-created"
                      kind="created"
                      date={pr.createdAt}
                    />
                  ),
                });

                // Commits from `ahead` — carried as bare markers; adjacent runs
                // coalesce into a single "pushed N commits" row after sorting.
                // Ordered and shown by committer date (a rewrite restamps it), and
                // pushed oldest-first from a copy: commits replayed in one rewrite
                // share a committer second, and the stable sort keeps their order.
                for (const c of [...ahead].reverse()) {
                  entries.push({
                    date: c.committerDate,
                    sortKey: 1,
                    commit: {
                      id: c.hash,
                      subject: c.subject,
                      shortSha: c.hash.slice(0, 7),
                      author: c.author,
                      date: c.committerDate,
                    },
                  });
                }

                // Comments (existing cards, every callback preserved).
                for (const c of pr.comments) {
                  entries.push({
                    date: c.createdAt,
                    sortKey: 2,
                    node: (
                      <LocalComment
                        key={c.id}
                        comment={c}
                        onQuote={() => quoteReply(c.body)}
                        onSaveEdit={(body) => editComment(c.id, body)}
                        onDelete={() => setDeletingCommentId(c.id)}
                        onHide={() => setCommentHidden(c.id, true)}
                        onUnhide={() => setCommentHidden(c.id, false)}
                        mentions={mentions}
                      />
                    ),
                  });
                }

                // Terminal lifecycle marker: merged, or closed (with a graceful
                // timestamp-less marker for older records that predate closedAt).
                if (pr.status === "merged") {
                  entries.push({
                    date: pr.mergedAt ?? "",
                    sortKey: 3,
                    node: (
                      <LocalPrLifecycleRow
                        key="lifecycle-merged"
                        kind="merged"
                        date={pr.mergedAt}
                      />
                    ),
                  });
                } else if (pr.status === "closed" && pr.closedAt) {
                  entries.push({
                    date: pr.closedAt,
                    sortKey: 3,
                    node: (
                      <LocalPrLifecycleRow
                        key="lifecycle-closed"
                        kind="closed"
                        date={pr.closedAt}
                      />
                    ),
                  });
                }

                // Coalesce adjacent commit markers into grouped "pushed N" rows;
                // everything else renders its own node.
                const rendered = coalesceCommitRuns(
                  sortTimeline(entries),
                  (run, runStart) => (
                    <PushedCommitsRow
                      key={`push-${runStart}-${run[0].id}`}
                      commits={run}
                      onSelectCommit={(hash) => {
                        setSelectedCommitHash(hash);
                        pickSection("commits");
                      }}
                    />
                  ),
                );

                return <div className="space-y-4">{rendered}</div>;
              })()}
            </div>
          </ConversationScrollArea>
          {/* Shown for closed PRs too, so you can comment / quote-reply after
              closing; approving stays open-only. */}
          <CommentComposer
            toastClearance
            ref={composerRef}
            value={comment}
            onChange={setComment}
            onSubmit={addComment}
            onClear={() => setComment("")}
            submitLabel="Comment"
            ariaLabel="Leave a note"
            placeholder="Leave a note…"
            mentions={mentions}
            actions={
              pr.status === "open" && (
                <ApproveToggle
                  pressed={approvalPressed}
                  heldReason={approveHeldReason}
                  onToggle={() => void toggleApprove()}
                />
              )
            }
          />
        </>
      )}

      {section === "commits" &&
        (selectedCommitHash ? (
          <div className={cn("flex flex-col", DETAIL_BODY_MIN_CLASS)}>
            <div className="border-b px-4 py-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  commitLanding.leave(selectedCommitHash);
                  setSelectedCommitHash(null);
                }}
                aria-label="Back to commits"
                className="-ml-2 h-7 text-muted-foreground hover:text-foreground"
              >
                ‹ Commits
              </Button>
            </div>
            {/* Local commits exist in the repo, so the full commit detail (with
                its actions menu — checkout/revert/cherry-pick/amend) applies. */}
            <div className="min-h-0 flex-1">
              <CommitDetailView
                repoPath={repoPath}
                hash={selectedCommitHash}
                filterSurface="local-pr-commits"
                landsOnMount
                headIsCurrent={headIsCurrent}
              />
            </div>
          </div>
        ) : (
          <div className={cn("flex flex-col", DETAIL_BODY_MIN_CLASS)}>
            {/* Holds no state, so the remount drops only its scroll offset. */}
            <CommitsList
              key={columnIdentity}
              commits={ahead.map((c) => ({
                id: c.hash,
                subject: c.subject,
                shortSha: c.hash.slice(0, 7),
                author: c.author,
                date: c.date,
              }))}
              emptyMessage="No commits to merge."
              onSelect={setSelectedCommitHash}
              selectedId={selectedCommitHash}
              listRef={commitLanding.listRef}
            />
          </div>
        ))}

      {section === "files" && (
        <div className={cn("flex flex-col", DETAIL_BODY_MIN_CLASS)}>
          <BranchDiffView
            repoPath={repoPath}
            base={pr.base}
            compare={pr.head}
            filterSurface="local-pr-files"
            revealInScrollHost
            workingTree={headIsCurrent}
          />
        </div>
      )}
    </>
  );
  return (
    <div
      ref={find.paneRef}
      tabIndex={-1}
      data-focus-rescue=""
      className="flex h-full flex-col outline-none"
      onKeyDown={find.onPaneKeyDown}
    >
      {viewSink}
      <div
        ref={columnRef}
        tabIndex={-1}
        className={cn(DETAIL_SCROLL_CLASS, "outline-none")}
      >
        {columnContent}
      </div>
      <div
        ref={actionBarRef}
        className="flex flex-wrap items-center gap-2 border-t p-3"
      >
        {pr.status === "open" && (
          <>
            {mergeReason === MERGE_DIRTY_TREE && (
              <MergeReasonLine>{MERGE_DIRTY_TREE}</MergeReasonLine>
            )}
            {/* Only while it is Merge's reason: under any other, approving again
                wouldn't open Merge. */}
            {approvalLine !== null && mergeReason === approvalLineText && (
              <MergeReasonLine>
                {approvalLine.map((part) =>
                  part.kind === "text" ? (
                    part.text
                  ) : (
                    <span
                      key={part.kind}
                      className={APPROVAL_LINE_CLASS[part.kind]}
                    >
                      {part.text}
                    </span>
                  ),
                )}
              </MergeReasonLine>
            )}
            {forgeFeatureReady(ghStatus.data, "mrCreate") && (
              <DisabledReasonButton
                ref={publishRef}
                variant="outline"
                size="sm"
                disabled={resolveBlocksClose}
                reason={
                  preparing ? UPDATE_PREPARING_REASON : UPDATE_UNFINISHED_REASON
                }
                onClick={() => {
                  dialogOwnerRef.current = columnIdentity;
                  setPromoteOpen(true);
                }}
                title={`Push the branch and open this ${promoteNoun} on ${promoteLabel}`}
              >
                {/* ProviderIcon forwards no attributes, so the wrapper carries the
                    `data-icon` the button's leading-icon padding keys off. An unset
                    provider takes the same GitHub default providerLabel does. */}
                <span data-icon="inline-start" className="flex">
                  <ProviderIcon provider={provider ?? "github"} />
                </span>
                Publish to {promoteLabel}
              </DisabledReasonButton>
            )}
            {/* The label swaps while a note rides along: the action changed
                meaning, and only the label reaches a viewer before the click. */}
            <DisabledReasonButton
              variant="outline"
              size="sm"
              disabled={statusHeld || resolveBlocksClose}
              reason={closeReason}
              onClick={() => void setStatus("closed")}
              title={
                draftRidesStateChange
                  ? "Closes and posts your draft as a comment"
                  : undefined
              }
            >
              {draftRidesStateChange ? "Close with comment" : "Close"}
            </DisabledReasonButton>
            {/* One right-aligned group, so at a narrow pane Approve and Merge wrap
                together and stay under the reason line. */}
            <div
              ref={mergeActionsRef}
              className="ml-auto flex shrink-0 items-center gap-2"
            >
              <ApproveToggle
                pressed={approvalPressed}
                heldReason={approveHeldReason}
                onToggle={() => void toggleApprove()}
              />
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
                  <DropdownMenuItem
                    disabled={
                      !isMergeMethodAllowed(rulesConfig, pr.base, "merge")
                    }
                    onClick={() => openMergeDialog("merge")}
                  >
                    {MERGE_LABEL.merge}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={
                      !isMergeMethodAllowed(rulesConfig, pr.base, "squash")
                    }
                    onClick={() => openMergeDialog("squash")}
                  >
                    {MERGE_LABEL.squash}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={
                      !isMergeMethodAllowed(rulesConfig, pr.base, "rebase")
                    }
                    onClick={() => openMergeDialog("rebase")}
                  >
                    {MERGE_LABEL.rebase}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </>
        )}
        {pr.status === "closed" && (
          <>
            <span className="flex-1" />
            <DisabledReasonButton
              variant="outline"
              size="sm"
              disabled={statusHeld}
              reason="Saving…"
              onClick={() => void setStatus("open")}
              title={
                draftRidesStateChange
                  ? "Reopens and posts your draft as a comment"
                  : undefined
              }
            >
              <ArrowCounterClockwiseIcon data-icon="inline-start" />
              {draftRidesStateChange ? "Reopen with comment" : "Reopen"}
            </DisabledReasonButton>
          </>
        )}
      </div>

      {/* Keyed: a run goes on after a switch, and its later writes would otherwise start with
          the other repository's options. */}
      <PromoteLocalPrDialog
        key={visitKey}
        repoPath={repoPath}
        pr={pr}
        open={promoteOpen}
        onOpenChange={setPromoteOpen}
        finalFocus={(popup) => dialogFinalFocus(publishRef.current, popup)}
      />

      {/* `pending` is this dialog's own run; another PR's local merge is a hold,
          named by `mergeReason`. */}
      <MergePrDialog
        open={mergeOpen}
        onClose={() => setMergeOpen(false)}
        target={{ kind: "local" }}
        headRefName={pr.head}
        baseRefName={pr.base}
        strategyLabel={MERGE_LABEL[mergeStrategy]}
        pending={ownsSlot(mergeRunFor)}
        heldReason={(() => {
          switch (true) {
            case ownsSlot(mergeRunFor):
              return undefined;
            case mergeBlocked:
              return mergeReason;
            case methodBlocked:
              return MERGE_METHOD_RULE_REASON;
            default:
              return undefined;
          }
        })()}
        onConfirm={() => void confirmLocalMerge()}
        finalFocus={(popup) => dialogFinalFocus(mergeActionsRef.current, popup)}
        draft={mergeDraft}
        failure={
          mergeFailure !== null && mergeFailure.session === mergeSession
            ? mergeFailure.text
            : undefined
        }
      />

      <EditTitleBodyDialog
        form={edit.form}
        open={edit.open}
        onOpenChange={(open) => {
          // The dialog stays mounted, so cancel any in-flight generation on close.
          if (!open) prGen.cancel();
          edit.setOpen(open);
        }}
        discardNoun="pull request"
        title="Edit pull request"
        description="Updates the title and description of this local pull request."
        mentions={mentions}
        onGenerate={aiEnabled ? runGenerate : undefined}
        generating={prGen.generating}
        generateDisabled={ahead.length === 0}
        belowBody={
          canLinkIssues ? (
            <LinkedIssuesField
              repoPath={repoPath}
              lens="origin"
              chips={linkedIssues}
              onToggleKeyword={toggleIssueKeyword}
              onRemove={removeIssue}
              onPick={pickIssue}
              disabled={prGen.generating}
              appliedOn="save"
            />
          ) : undefined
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
              disabled={ahead.length === 0 || editSaveRunning}
              reason={editSaveRunning ? ACT_PENDING_REASON : null}
              onClick={runGenerate}
              // The chord is only offered while it would do something — a
              // disabled Generate's shortcut is dead too.
              title={
                ahead.length > 0
                  ? `Generate the title and description with AI${generateHint}`
                  : "Generate the title and description with AI"
              }
            >
              <SparkleIcon data-icon="inline-start" />
              Generate
            </DisabledReasonButton>
          )
        }
      />

      <DeleteCommentDialog
        commentId={deletingCommentId}
        onClose={() => setDeletingCommentId(null)}
        description="Removes this comment from the local pull request. This cannot be undone."
        onConfirm={(commentId) => {
          deleteComment(commentId);
          setDeletingCommentId(null);
        }}
      />

      {recovery.dialog}
    </div>
  );
}
