import { CopyIcon, DotsThreeVerticalIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  useDeferredValue,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { CommitAuthorAvatar } from "@/components/commit-author-avatar";
import {
  ignoreHeldEnter,
  keepFocusInView,
  landFocus,
} from "@/components/confirm-swap-focus";
import {
  DetailRail,
  DetailRailFilterStatus,
  DetailRailRow,
} from "@/components/detail-rail";
import { DiffStat } from "@/components/diff-stat";
import { FileRowPath, FileTreeRows } from "@/components/file-tree-rows";
import type { MarkdownRefs } from "@/components/markdown/markdown-refs";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
  FILE_FILTER_SURFACES,
  type FileFilterSurface,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import {
  useFileListOrder,
  useFileListTree,
  useFoldHidden,
} from "@/components/use-file-list-tree";
import { AmendForcePushDialog } from "@/features/commit/AmendForcePushDialog";
import {
  DegradedListNotice,
  useRetryFocusRescue,
} from "@/features/conversations/ConversationListPanel";
import {
  detailNoticeMessage,
  refreshFailed,
  resolveDetailPane,
} from "@/features/conversations/remote-section-state";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { DiffSurface, type LineWidget } from "@/features/diff/DiffSurfaceLazy";
import {
  FileSlots,
  keyedPaneView,
  placeholderPaneView,
  type SlotRead,
  useFileSlots,
  usePaintedView,
  useSlotRead,
  useSlotWidget,
} from "@/features/diff/file-slot";
import { JiraRefRow } from "@/features/issues/JiraRefRow";
import {
  CommitComments,
  CommitLineComposer,
  type DiffSections,
  landCommentFileJump,
  useCommentPins,
  useCommitCommentsGate,
  useCommitLineAnchors,
} from "@/features/pulls/CommitComments";
import { usePrCapabilities } from "@/features/pulls/usePrCapabilities";
import { isConflictedEntry } from "@/features/repository/bulk-row-targets";
import { PROMOTION_BLOCKS_CHECKOUT } from "@/features/repository/checkout-copy";
import {
  openCommitPage,
  useViewOnHost,
  ViewCommitItem,
} from "@/features/repository/view-on-host";
import { clipTitleFromText } from "@/lib/clip-title";
import { copyText } from "@/lib/clipboard";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
  resetDetailColumn,
} from "@/lib/detail-column";
import { presentError } from "@/lib/error-summary";
import { useFocusHandoff } from "@/lib/focus-handoff";
import { focusIsLost } from "@/lib/focus-lost";
import { FOCUS_RESCUE_ATTR } from "@/lib/focus-rescue";
import { type CommitParent, headBranchPin } from "@/lib/git/api";
import { sameDiffContent } from "@/lib/git/diff-content";
import { splitUnifiedDiff } from "@/lib/git/diff-split";
import {
  commitParentsOptions,
  opStateOptions,
  repoStatusOptions,
  useCheckoutCommit,
  useCherryPick,
  useCommitAuthorAvatarIndex,
  useCommitComments,
  useCommitDetails,
  useCommitFileDiff,
  useCommitFiles,
  useCommitOnRemote,
  useForgeStatus,
  useHoverPrefetch,
  useLog,
  usePrefetchCommitFileDiff,
  useRemoteCommitDiff,
  useRevertCommit,
} from "@/lib/git/queries";
import {
  type CommitCommentOut,
  type FileDiff,
  type ForgeProvider,
  providerLabel,
  type RepoStatus,
} from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/handler-registry";
import { useAvailableActions, useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { toastErrorFrom } from "@/lib/origin-toast";
import { useConfirm } from "@/lib/stores/confirm";
import {
  landedIn,
  originNoteFor,
  refuseIfSwitched,
} from "@/lib/stores/notifications";
import { useRepoVisitKey, useRepoVisitReset } from "@/lib/stores/repo-visit";
import { type HistoryDatesHold, useUiStore } from "@/lib/stores/ui";
import { promotionBlocksCheckout } from "@/lib/stores/worktree-removal";
import { parseableDate } from "@/lib/time";
import { cn, PLACEHOLDER_FADE } from "@/lib/utils";
import {
  AMEND_HOLD_HINT,
  CHERRY_PICK_ALREADY_APPLIED,
  checkoutCommitConfirm,
  checkoutCommitSuccessToast,
  cherryPickCommitConfirm,
  type MergeParentOp,
  OP_IN_PROGRESS_HINT,
  revertCommitConfirm,
} from "./commit-confirms";
import { MetaLane, MetaSeparator } from "./commit-meta-row";
import { EditDatesDialog, type EditDatesTarget } from "./EditDatesDialog";
import { RESOLVE_CONFLICTS_HINT } from "./edit-dates-route";
import { headAgrees } from "./editable-set";
import { FileRowActions } from "./FileRowActions";
import { MergeParentDialog, type MergePickTarget } from "./HistoryDialogs";
import { useFileRowDialogs } from "./use-file-row-dialogs";
import { useInHeadHistory, useRepoHead } from "./use-head-history";
import { useAmendWithConfirm } from "./useAmendCommit";

/** Where a revert or cherry-pick from the detail view goes once the commit's
 *  parents are read. */
type MergeRoute = "dialog" | "plain" | "stale";

/** Whether the meta row also shows the committer date: both dates parse and
 *  their instants (one instant can carry two offsets) differ by at least one
 *  minute, either way. Otherwise the row shows the author date alone, or no
 *  date when that doesn't parse. */
function datesDiffer(authored: string, committed: string): boolean {
  if (!parseableDate(authored) || !parseableDate(committed)) return false;
  return Math.abs(Date.parse(committed) - Date.parse(authored)) >= 60_000;
}

/** Edit dates' reason off HEAD where History's route isn't live for this
 *  commit and no History row is known to explain it: the commit isn't
 *  History's selection, or this view is shown outside the History tab. */
const EDIT_DATES_ELSEWHERE_HINT =
  " (only the latest commit, or an unpushed commit in History)";

/** Edit dates' reason off HEAD for History's own selection, shown in the
 *  History tab, while History holds the route: the commit's row there says
 *  why. */
const EDIT_DATES_HISTORY_ROW_HINT = " (see its row in History)";

/** Edit dates' reason in the History tab while History offers no single
 *  commit, mirroring its palette action's gate. */
const HISTORY_DATES_HOLD_HINT: Record<HistoryDatesHold, string> = {
  "multi-select": " (select only this commit in History)",
  search: " (clear History's search first)",
};

/** The same hold's sentence when a route reaches Edit dates anyway. */
const HISTORY_DATES_HOLD_TOAST: Record<HistoryDatesHold, string> = {
  "multi-select": "Select only this commit in History to edit its dates.",
  search: "Clear History's search to edit this commit's dates.",
};

/** A painted commit's identity: its repository and its hash. */
function paintedCommitKey(
  repo: string,
  hash: string | undefined,
): string | undefined {
  return hash === undefined ? undefined : JSON.stringify([repo, hash]);
}

/** A comment's file jump: the repository and commit its comment showed under. */
interface CommentJump {
  repo: string;
  hash: string;
  path: string;
}

/** What the view shows: the selected commit, the one painted, the open file. */
interface JumpView {
  repo: string;
  hash: string;
  rendered: string;
  path: string | null;
}

/** A jump lands only while its comment's commit is both painted and selected
 *  in its repository, on the file it named. */
function commentJumpShows(owed: CommentJump, now: JumpView): boolean {
  return (
    owed.repo === now.repo &&
    owed.hash === now.hash &&
    owed.hash === now.rendered &&
    owed.path === now.path
  );
}

/** Unmerged entries with no operation stopped: Edit dates refuses. */
const selectUnresolved = (s: RepoStatus) => s.entries.some(isConflictedEntry);

/** The view's loading state, which a host draws too while it reads a commit
 *  ahead of this view. */
export function CommitDetailSkeleton() {
  return (
    <div className="space-y-3 p-4">
      <Skeleton className="h-5 w-2/3" />
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="h-32 w-full" />
    </div>
  );
}

export function CommitDetailView({
  repoPath,
  hash,
  filterSurface = "history",
  landsOnMount = false,
  headIsCurrent = true,
  interactive = true,
  round = 0,
}: {
  repoPath: string;
  hash: string;
  /** The host pane whose file-filter text this view shares. */
  filterSurface?: FileFilterSurface;
  /** A drill-in that replaced a list: a mount with focus lost lands it here. */
  landsOnMount?: boolean;
  /** False where the commit is listed for a branch that isn't checked out here,
   *  which leaves out the file menus' working-tree items even for a commit the
   *  checked-out history holds. */
  headIsCurrent?: boolean;
  /** False while a host holds this view inert under a newer selection, or shows
   *  another in its place: `inert` doesn't reach a portaled popup or the command
   *  palette, so the actions menu closes and the palette's action is withdrawn
   *  here, and a revert or cherry-pick still reading the commit's parents is
   *  dropped. */
  interactive?: boolean;
  /** Changed by a host that hid this view when it brings it back with nothing of
   *  its own to go on from (another commit, or one whose reads failed): what the
   *  view showed before then never stands in for what loads after. */
  round?: number;
}) {
  const details = useCommitDetails(repoPath, hash, round);
  const files = useCommitFiles(repoPath, hash, round);
  // Batch-resolve commit-author avatars (GitHub-only; deduped by react-query).
  useCommitAuthorAvatarIndex(repoPath);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  // Another commit drops the file picked by hand and closes the actions menu,
  // whose items act on the commit shown now: in render, not an effect, or they
  // would be live for a frame on a commit the menu wasn't opened on.
  const [lastHash, setLastHash] = useState(hash);
  if (hash !== lastHash) {
    setLastHash(hash);
    setSelectedPath(null);
    setActionsOpen(false);
  }
  const orderedFiles = useFileListOrder(files.data ?? []);
  const foldHidden = useFoldHidden(
    "commit-detail",
    FILE_FILTER_SURFACES[filterSurface].scope,
    hash,
  );
  const filter = useFileListFilter({
    ...FILE_FILTER_SURFACES[filterSurface],
    files: orderedFiles,
    settled: files.data !== undefined && !files.isPlaceholderData,
    picked: selectedPath,
    onPick: setSelectedPath,
    defaultHidden: foldHidden,
  });
  const tree = useFileListTree({
    filter,
    kind: "commit-detail",
    entity: hash,
    onPick: setSelectedPath,
  });
  // A host holds this view before it shows another in its place, and that one can
  // share the filter text. Pinned here, the open file survives a change of it, and
  // so does a comment being written on the file.
  const pinOpen = useEffectEvent(() => tree.rail.tree?.pinOpen());
  useLayoutEffect(() => {
    if (!interactive) pinOpen();
  }, [interactive]);
  // See `useFileListFilter` for the `openPath` rules across layout changes.
  // The path is derived, so there's no empty-selection frame while an effect
  // catches up.
  const effectivePath = filter.openPath;
  // Drive the diff off a deferred path so rapidly arrowing the file list only
  // fetches + renders the file you land on, not every one passed (each fetch's
  // large IPC payload otherwise deserializes on the main thread and stalls
  // input). The file-list highlight still uses effectivePath, so it stays live.
  const deferredPath = useDeferredValue(effectivePath);
  // Fetch only once the path is one this commit actually changed. The path comes
  // FROM the file list, so it's the previous commit's both while that list is a
  // placeholder AND for the deferred frame after it settles — and a fetch there
  // "succeeds" with an empty diff, flashing "No changes to show". Per slot path:
  // a held slot's file stays in the list it settled with, since a new list means
  // a new commit, which never holds.
  const diffEnabledFor = (path: string) =>
    !files.isPlaceholderData &&
    (files.data?.some((f) => f.path === path) ?? false);
  // The file's diff swaps through the pane's two-slot hold, within this commit;
  // another commit re-targets the shown slot in place.
  const diffTarget = deferredPath
    ? keyedPaneView(repoPath, hash, deferredPath, deferredPath)
    : placeholderPaneView(hash);
  const diffSlots = useFileSlots(diffTarget);
  // What the visible slot has mounted, which the comment list reads.
  const painted = usePaintedView(diffSlots);
  // Open list edits: kept out of the pane's anchors and in the list.
  const pins = useCommentPins();
  // The commit the header shows: while the selected one's details are still a
  // placeholder, the last one whose details settled (the placeholder's source).
  const [settledHash, setSettledHash] = useState(hash);
  if (!details.isPlaceholderData && details.data && settledHash !== hash)
    setSettledHash(hash);
  const renderedHash = details.isPlaceholderData ? settledHash : hash;

  // Commit-comment surface — mirrors the PR Commits drill-in (PrCommitDetail),
  // shown only when the repo has a ready forge whose provider takes commit
  // comments and a commit is on the remote. It follows the RENDERED commit, so a
  // switch keeps the shown commit's list until the next one's details land; from
  // then it renders on that commit's held verdict, but every forge fetch and
  // write waits for its own. A local-only repo issues ZERO forge calls. All these
  // hooks sit ABOVE the early returns to keep hook order stable across skeleton
  // frames.
  const forge = useForgeStatus(repoPath);
  const provider = forge.data?.provider;
  const providerKey = provider ?? "github";
  const remoteLabel = providerLabel(provider);
  const { canCommentCommits } = usePrCapabilities(forge.data, provider);
  const gate = useCommitCommentsGate(repoPath);
  // Starts the selected commit's verdict while the previous one is still shown,
  // so it is usually cached by the time the rendered verdict below moves to it.
  useCommitOnRemote(repoPath, gate ? hash : null);
  const onRemote = useCommitOnRemote(repoPath, gate ? renderedHash : null);
  // The held verdict drives RENDERING only: a held `true` can name a commit the
  // forge lacks. The settled gate is `commentsReady` here, and inside
  // CommitComments `enabled && !held` (its read) plus `writesHeld` (its writes).
  const verdictHeld = gate && onRemote.isPlaceholderData;
  const showComments = gate && onRemote.data === true;
  const commentsReady = showComments && !onRemote.isPlaceholderData;
  // Origin lens: the History surface reads a repo's OWN commits (the fork's
  // origin); the fork/upstream lens is a PR/Issues-tab affordance.
  const comments = useCommitComments(
    repoPath,
    commentsReady ? renderedHash : null,
    "origin",
  );
  // GitHub commit-comment `position` mapping must walk GitHub's OWN patch (local
  // git's diff can differ — rename detection, context), so we fetch the forge's
  // diff only for GitHub. GitLab/Bitbucket anchor by plain line and need none.
  // Fetched only when needed: a comment anchored by position alone, or pointer or
  // focus entering this commit's diff (the line composer's prerequisite).
  const needsPatchWalk =
    comments.data?.some(
      (c) => c.path != null && c.line == null && c.position != null,
    ) ?? false;
  const [diffIntentHash, setDiffIntentHash] = useState<string | null>(null);
  const diffIntent = diffIntentHash === renderedHash;
  const armDiff = () => {
    if (!diffIntent) setDiffIntentHash(renderedHash);
  };
  // Keyboard parity with a resting pointer's move: focus already inside the diff
  // when the commit changes re-arms the new one, since no focus event fires.
  const diffRegion = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (diffRegion.current?.contains(document.activeElement))
      setDiffIntentHash(renderedHash);
  }, [renderedHash]);
  const remoteDiff = useRemoteCommitDiff(
    repoPath,
    providerKey === "github" && commentsReady && (needsPatchWalk || diffIntent)
      ? renderedHash
      : null,
  );
  const remoteSections = useMemo(
    () => splitUnifiedDiff(remoteDiff.data ?? ""),
    [remoteDiff.data],
  );
  // The one patch the slot's anchors, its line composer and the comment list
  // all resolve a `position` against, so a comment never resolves on one side
  // only. A failed refetch keeps its answer, still this commit's: the read is
  // sha-addressed.
  const commentPatch =
    providerKey === "github" && remoteDiff.data !== undefined
      ? remoteSections
      : undefined;

  // Line-anchored comments + the inline composer target the RENDERED file: each
  // diff slot computes them for its own path (CommitFileDiffSlot), so a held
  // file never shows the next one's anchors.
  // Inline comment bodies linkify against the same origin-lens repo they were
  // read from; the resolved provider only, never `providerKey`'s GitHub default.
  const commentRefs: MarkdownRefs | undefined = provider
    ? { provider, repoPath, lens: "origin" }
    : undefined;
  // While the header lags the selection, the diff is still the rendered commit's
  // only as long as the file list is a placeholder too: a settled list starts
  // the selected commit's diff, which must not take the rendered one's anchors.
  // The slot folds this into the one gate its anchors and its report share.
  const anchorsMatchDiff = renderedHash === hash || files.isPlaceholderData;
  // Both commit queries keep serving the PREVIOUS commit while the selected one
  // loads, so everything derived from them is that commit's until it lands.
  const stale = details.isPlaceholderData || files.isPlaceholderData;

  // Same actions as the history list's right-click menu (minus the
  // dialog-driven ones), surfaced behind a visible ⋯ for discoverability.
  const log = useLog(repoPath);
  // Its oid gates Amend; its branch name is in the cherry-pick prompt.
  const head = useRepoHead(repoPath);
  // The commit the file rows belong to; undefined while they are the previous one's.
  const rowsOf =
    files.data !== undefined && !files.isPlaceholderData ? hash : undefined;
  const inHistory = useInHeadHistory(
    repoPath,
    hash,
    head?.oid ?? null,
    headIsCurrent && rowsOf !== undefined,
  );
  const queryClient = useQueryClient();
  const { requestAmend, forcePushDialog } = useAmendWithConfirm(repoPath);
  // HEAD's dates change here; any other commit routes through History's
  // palette action, which owns the editable set, and only for the commit
  // History has selected.
  const [editDates, setEditDates] = useState<EditDatesTarget | null>(null);
  // The dialog and the actions menu belong to the repository visit they opened in.
  useRepoVisitReset(repoPath, () => {
    setEditDates(null);
    setActionsOpen(false);
  });
  const visitKey = useRepoVisitKey(repoPath);
  const viewOnHost = useViewOnHost(repoPath);
  // A hidden tab's view unregisters, so the entry opens the commit on screen.
  useHotkeyAction(
    "view-commit-on-forge",
    () => void openCommitPage(queryClient, repoPath, hash, viewOnHost),
    viewOnHost.present && interactive,
  );
  const datesRouteLive = useAvailableActions().has("edit-commit-dates");
  const storeSelectedHash = useUiStore((s) => s.selectedCommitHash);
  // Compare and a local pull request host this view too; there, History's
  // row isn't on screen to explain a held route.
  const inHistoryTab = useUiStore((s) => s.repoTab === "history");
  // History's own multi-selection or search holds both routes there; other
  // hosts have no History selection to defer to.
  const historyHold = useUiStore((s) => s.historyDatesHold);
  const selectionHold = inHistoryTab ? historyHold : null;
  // Edit dates holds through a merge/rebase/cherry-pick/revert, as History's
  // row does. Fetched only while the actions menu is open; otherwise it serves
  // whatever the cache holds. A pending or failed read holds nothing (the
  // dialog still refuses).
  const opState = useQuery({
    ...opStateOptions(repoPath),
    enabled: actionsOpen,
  }).data;
  const opInProgress = Boolean(
    opState?.merging ||
      opState?.rebasing ||
      opState?.cherryPicking ||
      opState?.reverting,
  );
  // From the status read `head` already observes, so it adds no fetch.
  const unresolved =
    useQuery({
      ...repoStatusOptions(repoPath),
      select: selectUnresolved,
    }).data === true;
  const datesHeld = opInProgress || unresolved;
  const checkoutCommit = useCheckoutCommit(repoPath);
  const revertCommit = useRevertCommit(repoPath);
  const cherryPick = useCherryPick(repoPath);
  // One stay of this commit on screen as itself, compared by identity: another
  // commit, a hold, a hidden tab or an unmount ends it, and coming back starts a
  // new one.
  const stay = useRef<{ repoPath: string; hash: string } | null>(null);
  useLayoutEffect(() => {
    stay.current = interactive ? { repoPath, hash } : null;
    return () => {
      stay.current = null;
    };
  }, [interactive, repoPath, hash]);
  // A merge commit's revert or cherry-pick, awaiting its mainline parent.
  const [mergePick, setMergePick] = useState<
    (MergePickTarget & { repo: string }) | null
  >(null);
  const prefetchFileDiff = usePrefetchCommitFileDiff(repoPath);
  const hoverPrefetch = useHoverPrefetch();
  const logTop = log.data?.pages[0]?.[0]?.hash;
  const isLatest = logTop === hash;
  // Amend needs the log top AND status HEAD: an outside commit reaches status
  // first, and an amend chosen in that window would land already held.
  const isHead = isLatest && headAgrees(logTop, head?.oid);
  const datesViaHistory = datesRouteLive && storeSelectedHash === hash;
  // After Edit dates changes the commit, focus lands on the actions trigger:
  // the dialog's close lands it when the trigger is mounted, else the
  // trigger's ref does once the rewritten commit's view renders it. The landing
  // is stamped with its repo: this instance survives a repo switch, and a
  // trigger mounted for another repo is not the one the change was made from.
  const actionsTrigger = useRef<HTMLButtonElement | null>(null);
  const landOnActions = useRef<{ repo: string } | null>(null);
  const actionsTriggerRef = (node: HTMLButtonElement | null) => {
    actionsTrigger.current = node;
    if (node === null || landOnActions.current === null) return;
    if (landOnActions.current.repo !== repoPath) {
      landOnActions.current = null;
      return;
    }
    // Focus on the body or a container of the trigger (the view's focus
    // host) is focus nobody placed. Containment, not identity: this ref runs
    // before the host's own ref re-attaches in the same commit.
    const active = document.activeElement;
    if (active !== null && !active.contains(node)) {
      // Focus still in the closing dialog is landed by its close; anywhere
      // else the user moved on, and a later mount must not take focus back.
      if (active.closest("[data-edit-dates-dialog]") === null)
        landOnActions.current = null;
      return;
    }
    landOnActions.current = null;
    landFocus(node);
  };
  const onError = (e: unknown) => toastErrorFrom(repoPath, e);

  function openEditDates() {
    if (datesHeld) return;
    if (selectionHold !== null) {
      toast.info(HISTORY_DATES_HOLD_TOAST[selectionHold]);
      return;
    }
    if (!isHead) {
      dispatchAction("edit-commit-dates");
      return;
    }
    // The pin comes from the cached status branch: `head` above has no
    // detached flag to build one from. The cache can already name a newer HEAD
    // than this render's, and a pin on it would amend a commit never shown.
    const shownHead = queryClient.getQueryData<RepoStatus>(
      repoStatusOptions(repoPath).queryKey,
    )?.branch;
    if (!shownHead?.oid || shownHead.oid !== hash) return;
    setEditDates({
      hash,
      repo: repoPath,
      expectedHead: shownHead.oid,
      expectedBranch: headBranchPin(shownHead),
    });
  }

  // The commit renders only with both reads loaded, so the ladder merges them:
  // a failure beside the other read's refetch in flight hasn't settled.
  const pane = resolveDetailPane({
    pending: details.isPending || files.isPending,
    error: details.isError || files.isError,
    hasData: details.data !== undefined && files.data !== undefined,
    paused: details.isPaused || files.isPaused,
    fetching: details.isFetching || files.isFetching,
  });
  const failed =
    (details.isError || files.isError) &&
    !details.isFetching &&
    !files.isFetching &&
    !details.isPaused &&
    !files.isPaused;
  // Only the failed read refetches: a healthy one would churn its placeholder.
  const retryErrored = () => {
    if (details.isError) void details.refetch();
    if (files.isError) void files.refetch();
  };
  // Retry resets the failed read to pending, swapping the error arm for the
  // skeleton; every arm renders in the same host div, so focus lands there.
  const { hostRef, retryRef } = useRetryFocusRescue(
    pane === "error" && (details.isError || files.isError),
  );
  // Degraded content is the same arm, so a failed or recovered refresh never
  // moves focus.
  const arm = pane === "content-degraded" ? "content" : pane;
  // An arm swap or record switch that unmounts the focused node would drop
  // focus to <body>; land it on the host. Change-only, so a mount never takes
  // focus from elsewhere.
  const focusHost = useRef<HTMLDivElement | null>(null);
  const viewFrame = `${arm}:${hash}`;
  const lastViewFrame = useRef(viewFrame);
  useLayoutEffect(() => {
    if (lastViewFrame.current === viewFrame) return;
    lastViewFrame.current = viewFrame;
    if (document.activeElement === document.body)
      focusHost.current?.focus({ preventScroll: true });
  }, [viewFrame]);
  // A drill-in (`landsOnMount`) lands lost focus on the host once per mount:
  // opening it unmounts the row that held focus. The ref, not the deps, keeps
  // an <Activity> re-show from landing again.
  const mountLanded = useRef(false);
  useLayoutEffect(() => {
    if (mountLanded.current) return;
    mountLanded.current = true;
    if (landsOnMount && focusIsLost()) landFocus(focusHost.current);
  }, [landsOnMount]);
  // The actions menu closed with the view, whose trigger can't take focus back:
  // it goes to the host that holds the view, unless the user already moved it.
  const landOutside = () => {
    const inMenu = document.activeElement?.closest('[role="menu"]') != null;
    if (!inMenu && !focusIsLost()) return false;
    return (
      focusHost.current?.parentElement?.closest<HTMLElement>(
        `[${FOCUS_RESCUE_ATTR}]`,
      ) ?? true
    );
  };
  // True exactly when the early returns below fall through to the content; they
  // keep their own pane comparisons, which the detail-pane retention scan reads.
  const commit = details.data;
  // The column and the header's subject and body scrollers open each commit at
  // the top. Reset in place, never by a re-key, so a focused subject keeps focus;
  // only for a commit other than the last one reset for, since an <Activity>
  // re-show replays this effect over the same commit.
  const columnRef = useRef<HTMLDivElement | null>(null);
  const subjectRef = useRef<HTMLHeadingElement | null>(null);
  const bodyRef = useRef<HTMLParagraphElement | null>(null);
  // The painted commit, repository-qualified: the view outlives a repository
  // switch, and two worktrees can show one SHA. A placeholder never crosses
  // repositories, so painted details are always this repository's.
  const paintedCommit = paintedCommitKey(repoPath, commit?.hash);
  const resetFor = useRef(paintedCommit);
  useLayoutEffect(() => {
    if (paintedCommit === undefined || paintedCommit === resetFor.current)
      return;
    resetFor.current = paintedCommit;
    for (const el of [subjectRef.current, bodyRef.current])
      if (el) el.scrollTop = 0;
    resetDetailColumn(columnRef.current);
    keepFocusInView(columnRef.current);
  }, [paintedCommit]);
  // A comment's file jump lands once its pick commits (`landCommentFileJump`),
  // and only while the commit its comment belongs to is both painted and
  // selected, in the repository it was armed in, on the file it named.
  const fileJump = useFocusHandoff<CommentJump>();
  const jumpNow: JumpView = {
    repo: repoPath,
    hash,
    rendered: renderedHash,
    path: effectivePath,
  };
  const liveJump = useRef(jumpNow);
  useLayoutEffect(() => {
    liveJump.current = jumpNow;
  });
  useLayoutEffect(() => {
    const view = {
      repo: repoPath,
      hash,
      rendered: renderedHash,
      path: effectivePath,
    };
    fileJump.commit(
      (owed) => commentJumpShows(owed, view),
      (owed, claim) => {
        if (!commentJumpShows(owed, liveJump.current)) return;
        landCommentFileJump(
          columnRef.current,
          diffRegion.current,
          owed.path,
          claim,
        );
      },
    );
  }, [repoPath, hash, renderedHash, effectivePath, fileJump]);
  const fileList = files.data;
  const contentArm =
    pane !== "skeleton" &&
    pane !== "offline" &&
    pane !== "error" &&
    !!commit &&
    !!fileList;
  // The actions menu closes with the view, and with the content it is drawn in,
  // which unmounts it without a word. In render, so it never reopens by itself.
  if (actionsOpen && !(interactive && contentArm)) setActionsOpen(false);
  const errorArm = pane !== "skeleton" && pane !== "offline" && !contentArm;
  // The status counts only while its list is on screen: the skeleton and error
  // arms render none, though the files read may have settled under them.
  const statusFilter = {
    ...filter.rail,
    settled: filter.rail.settled && contentArm,
  };
  // Drawn at the view's root, which outlives the rail its rows are in.
  const fileDialogs = useFileRowDialogs(repoPath, () => focusHost.current);
  const shell = (content: ReactNode) => (
    <div
      ref={(node) => {
        hostRef(node);
        focusHost.current = node;
      }}
      tabIndex={-1}
      data-focus-rescue=""
      // History's rewritten-row landing treats focus here as an app move.
      data-commit-detail-focus-host=""
      className="flex h-full flex-col outline-none"
    >
      {/* Outside the content's aria-busy wrapper, in every arm. */}
      <DetailRailFilterStatus filter={statusFilter} blank={errorArm} />
      {content}
      {fileDialogs.drawn}
    </div>
  );

  // Both reads are local ("always" networkMode), so they never park offline;
  // that arm keeps the loading state rather than claim a network wait.
  if (pane === "skeleton" || pane === "offline") {
    return shell(<CommitDetailSkeleton />);
  }
  if (pane === "error" || !contentArm) {
    const reason = details.isError
      ? details.error
      : files.isError
        ? files.error
        : null;
    return shell(
      <DiffPlaceholder
        message="Could not load this commit"
        action={
          reason ? (
            <div className="flex flex-col items-center gap-2">
              <p className="max-w-md text-center text-xs">
                {presentError(reason).summary}
              </p>
              <Button
                ref={retryRef}
                variant="outline"
                size="sm"
                className="cursor-pointer"
                onClick={retryErrored}
              >
                Retry
              </Button>
            </div>
          ) : undefined
        }
      />,
    );
  }

  const totalAdded = fileList.reduce((sum, f) => sum + f.added, 0);
  const totalDeleted = fileList.reduce((sum, f) => sum + f.deleted, 0);
  // Fade the stale content so the pane never passes it off as current. The ⋯
  // actions act on the `hash` prop, so they stay solid.
  const staleDim = stale && "opacity-80";
  // The diff pane keeps serving the previous file's diff for longer than the rest
  // (its query stays on placeholder data through the gated window above), so it
  // fades on its own state, and never over a held slot, which carries its own
  // dim: 0.8² reads as disabled.
  const diffDim =
    !diffSlots.holding &&
    (staleDim || diffSlots.read.placeholder) &&
    "opacity-80";
  // Busy through a hold too, and through the blank a slow file promotes into.
  const diffBusy =
    Boolean(diffDim) || diffSlots.holding || diffSlots.read.loading;

  // Identity comes from the `hash` PROP, never `commit.hash`: while the next
  // commit's details load, `details.data` is still the previous commit's
  // placeholder — copying from it would hand over the wrong SHA.
  function copyHash() {
    copyText(hash, "Commit hash copied");
  }

  // Each of these asks before it runs, in the same words as the History list's
  // menu. All three act on the `hash` PROP for the same reason `copyHash` does.
  async function doCheckoutCommit() {
    const checkoutIn = repoPath;
    if (!(await useConfirm.getState().ask(checkoutCommitConfirm(hash)))) return;
    if (refuseIfSwitched(checkoutIn, "nothing was checked out")) return;
    // Below the confirm: a promote can start while the prompt is open.
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    try {
      await checkoutCommit.mutateAsync(hash);
    } catch (e) {
      onError(e);
      return;
    }
    toast.success(checkoutCommitSuccessToast(hash, landedIn(checkoutIn).away));
  }

  // This view's commit carries no merge flag, so the parents are read on demand:
  // a merge opens the mainline-parent dialog, anything else gets the plain
  // confirm. A failed read takes the plain confirm too, since ordinary commits
  // never needed it and a merge then meets git's own error. Once the user left the
  // commit during the read, nothing runs, back on it or not.
  async function routeMergeCommit(op: MergeParentOp): Promise<MergeRoute> {
    const askedIn = repoPath;
    const askedFor = hash;
    const askedDuring = stay.current;
    let parents: CommitParent[] | null;
    try {
      parents = await queryClient.fetchQuery(
        commitParentsOptions(askedIn, askedFor),
      );
    } catch {
      parents = null;
    }
    if (askedDuring === null || stay.current !== askedDuring) return "stale";
    if (parents === null || parents.length < 2) return "plain";
    setMergePick({ hash: askedFor, op, repo: askedIn });
    return "dialog";
  }

  async function doRevertCommit() {
    if ((await routeMergeCommit("revert")) !== "plain") return;
    const revertIn = repoPath;
    if (!(await useConfirm.getState().ask(revertCommitConfirm(hash)))) return;
    if (refuseIfSwitched(revertIn, "nothing was reverted")) return;
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    void revertCommit
      .mutateAsync({ hash })
      .then(() =>
        toast.success(`Reverted ${hash.slice(0, 7)}${landedIn(revertIn).away}`),
      )
      .catch(onError);
  }

  async function doCherryPick() {
    if ((await routeMergeCommit("cherry-pick")) !== "plain") return;
    const pickIn = repoPath;
    const ok = await useConfirm
      .getState()
      .ask(cherryPickCommitConfirm(hash, head?.name ?? null));
    if (!ok || refuseIfSwitched(pickIn, "nothing was cherry-picked")) return;
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    let applied: boolean;
    try {
      applied = await cherryPick.mutateAsync({ hash });
    } catch (e) {
      onError(e);
      return;
    }
    if (applied) {
      toast.success(
        `Cherry-picked ${hash.slice(0, 7)}${landedIn(pickIn).away}`,
      );
    } else {
      toast.info(CHERRY_PICK_ALREADY_APPLIED, {
        description: originNoteFor(pickIn),
      });
    }
  }

  // The comments pane's file jumps carry a FORGE-derived path (GitHub's patch),
  // but the sidebar + effectivePath guard come from LOCAL `useCommitFiles`. On a
  // rename the two can name the same file differently, so a raw setSelectedPath
  // would silently no-op and snap the diff to the first file. Only honor the jump
  // when the local diff actually has that path; otherwise say so instead.
  const selectFileFromComments = (path: string) => {
    // The comments, or the list the check below reads, are another commit's.
    if (stale) return;
    if (!fileList.some((f) => f.path === path)) {
      toast.info(`${path} isn't in this commit's local diff`);
      return;
    }
    // The jump carries its comment's commit, since another can be selected
    // before it lands. The open file commits nothing, so it lands now, under the
    // same check.
    const owed = { repo: repoPath, hash: renderedHash, path };
    if (path === effectivePath) {
      if (commentJumpShows(owed, liveJump.current))
        landCommentFileJump(columnRef.current, diffRegion.current, path, true);
      return;
    }
    fileJump.arm(owed);
    setSelectedPath(path);
  };
  // Arrow keys walk the file list; the diff loads off a deferred path (above),
  // so rapid arrowing never fetches a diff per file passed — only the one
  // landed on. No neighbor prefetch on arrow: it fired on every pause and
  // stalled input. Mouse hover still warms a row's diff.
  const onFilesKeyDown = tree.onKeyDown;

  return shell(
    <>
      <div
        ref={columnRef}
        tabIndex={-1}
        // A click on the header's plain text lands here, which History reads
        // as the shell host's focus.
        data-commit-detail-focus-host=""
        className={cn(DETAIL_SCROLL_CLASS, "outline-none")}
        aria-busy={Boolean(staleDim)}
      >
        <header className="flex flex-col gap-1 border-b px-4 py-3">
          <h2
            ref={subjectRef}
            tabIndex={0}
            className={cn(
              "max-h-10 overflow-y-auto text-sm font-medium break-words outline-none focus-visible:ring-1 focus-visible:ring-ring/50",
              PLACEHOLDER_FADE,
              staleDim,
            )}
          >
            {commit.subject}
          </h2>
          {commit.body && (
            <p
              ref={bodyRef}
              className={cn(
                "max-h-24 overflow-y-auto text-xs whitespace-pre-wrap text-muted-foreground",
                PLACEHOLDER_FADE,
                staleDim,
              )}
            >
              {commit.body}
            </p>
          )}
          <MetaLane>
            <span
              className={cn(
                "relative flex min-w-0 items-center gap-2 pl-5",
                PLACEHOLDER_FADE,
                staleDim,
              )}
            >
              <MetaSeparator />
              <CommitAuthorAvatar
                name={commit.author}
                email={commit.authorEmail}
              />
              <span
                className="min-w-0 truncate"
                onMouseEnter={clipTitleFromText}
              >
                {commit.author}
              </span>
            </span>
            {parseableDate(commit.date) &&
              (datesDiffer(commit.date, commit.committerDate) ? (
                <div
                  className={cn(
                    "relative min-w-0 pl-5",
                    PLACEHOLDER_FADE,
                    staleDim,
                  )}
                >
                  <MetaSeparator />
                  <div className="overflow-hidden">
                    <div className="-ml-5 flex flex-wrap gap-y-1">
                      <span className="relative whitespace-nowrap pl-5">
                        <MetaSeparator />
                        authored <RelativeTime date={commit.date} />
                      </span>
                      <span className="relative whitespace-nowrap pl-5">
                        <MetaSeparator />
                        committed <RelativeTime date={commit.committerDate} />
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <span
                  className={cn(
                    "relative shrink-0 whitespace-nowrap pl-5",
                    PLACEHOLDER_FADE,
                    staleDim,
                  )}
                >
                  <MetaSeparator />
                  <RelativeTime date={commit.date} />
                </span>
              ))}
            <span className="relative shrink-0 pl-5">
              <MetaSeparator className={cn(PLACEHOLDER_FADE, staleDim)} />
              <button
                type="button"
                className="inline-flex items-center gap-1 font-mono hover:text-foreground"
                onClick={copyHash}
                title="Copy full hash"
              >
                {hash.slice(0, 7)}
                <CopyIcon className="size-3" />
              </button>
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-2 pl-2">
              <DiffStat
                added={totalAdded}
                deleted={totalDeleted}
                className={cn(
                  "flex items-center gap-2",
                  PLACEHOLDER_FADE,
                  staleDim,
                )}
              />
              <DropdownMenu open={actionsOpen} onOpenChange={setActionsOpen}>
                <DropdownMenuTrigger
                  ref={actionsTriggerRef}
                  onKeyDown={ignoreHeldEnter}
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Commit actions"
                    />
                  }
                >
                  <DotsThreeVerticalIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  className="min-w-56"
                  align="end"
                  finalFocus={interactive ? undefined : landOutside}
                  // The menu keeps focus while it fades out, and by then its
                  // items can name another commit: a press there runs none.
                  onClickCapture={(e) => {
                    if (!actionsOpen) e.stopPropagation();
                  }}
                >
                  <DropdownMenuItem
                    className={MENU_HELD_ROW_CLASS}
                    disabled={!isHead}
                    onClick={() => requestAmend(hash)}
                  >
                    Amend commit…
                    {(() => {
                      // Only HEAD can be amended; until the log and status agree
                      // on it, the row waits rather than claiming out of reach.
                      // A log that failed with nothing loaded (and isn't retrying)
                      // isn't refreshing.
                      if (isHead) return null;
                      if (log.data === undefined && refreshFailed(log))
                        return AMEND_HOLD_HINT["log-unread"];
                      if (
                        logTop === undefined ||
                        isLatest ||
                        hash === head?.oid
                      )
                        return AMEND_HOLD_HINT.refreshing;
                      return AMEND_HOLD_HINT["not-latest"];
                    })()}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_HELD_ROW_CLASS}
                    disabled={
                      datesHeld ||
                      selectionHold !== null ||
                      (!isHead && !datesViaHistory)
                    }
                    onClick={openEditDates}
                  >
                    Edit dates…
                    {(() => {
                      // The operation first, as History orders it; then
                      // History's selection, then Amend's own log and HEAD
                      // holds, then the route's.
                      switch (true) {
                        case opInProgress:
                          return OP_IN_PROGRESS_HINT;
                        case unresolved:
                          return RESOLVE_CONFLICTS_HINT;
                        case selectionHold !== null:
                          return HISTORY_DATES_HOLD_HINT[selectionHold];
                        case isHead || datesViaHistory:
                          return null;
                        case log.data === undefined && refreshFailed(log):
                          return AMEND_HOLD_HINT["log-unread"];
                        case logTop === undefined ||
                          isLatest ||
                          hash === head?.oid:
                          return AMEND_HOLD_HINT.refreshing;
                        case storeSelectedHash === hash &&
                          inHistoryTab &&
                          !datesRouteLive:
                          return EDIT_DATES_HISTORY_ROW_HINT;
                        default:
                          return EDIT_DATES_ELSEWHERE_HINT;
                      }
                    })()}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={doCheckoutCommit}>
                    Checkout commit
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={doRevertCommit}>
                    Revert changes in commit
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={doCherryPick}>
                    Cherry-pick commit
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => copyText(hash, "SHA copied")}
                  >
                    Copy SHA
                  </DropdownMenuItem>
                  <ViewCommitItem
                    item={DropdownMenuItem}
                    repoPath={repoPath}
                    sha={hash}
                    viewOnHost={viewOnHost}
                  />
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </MetaLane>
          {/* Inert as well as faded while the details are a placeholder: these
            are CLICKABLE links mined from the previous commit's message, kept
            only to hold their space. `empty:hidden` drops the wrapper when no
            key matches, so the header's gap never spaces an empty row. */}
          <div
            inert={details.isPlaceholderData}
            className={cn(
              "empty:hidden",
              PLACEHOLDER_FADE,
              details.isPlaceholderData && "opacity-80",
            )}
          >
            <JiraRefRow
              repoPath={repoPath}
              sources={[
                { label: "commit subject", text: commit.subject },
                { label: "commit message body", text: commit.body },
              ]}
            />
          </div>
        </header>

        <DegradedListNotice
          noun="this commit"
          degraded={pane === "content-degraded"}
          message={detailNoticeMessage({
            noun: "commit",
            isError: failed,
            stale,
          })}
          onRetry={failed ? retryErrored : undefined}
          className="shrink-0 border-b px-4 py-1.5"
        />
        <div className={cn("flex min-w-0 flex-col", DETAIL_BODY_MIN_CLASS)}>
          <DetailRailRow>
            <DetailRail
              ariaLabel="Changed files"
              className={cn(PLACEHOLDER_FADE, staleDim)}
              filter={tree.rail}
            >
              {/* overflow-hidden contains the list's natural height (vendored Root is
                `relative`-only) so a long file list can't leak a window scrollbar. */}
              <ScrollArea className="min-h-0 flex-1 overflow-hidden">
                <FileRowActions
                  repoPath={repoPath}
                  openDialog={fileDialogs.open}
                  view={
                    rowsOf === undefined
                      ? undefined
                      : {
                          kind: "ready",
                          version: {
                            rev: rowsOf,
                            olderRev: `${rowsOf}~1`,
                            source: "local",
                            deletedIn: "commit",
                          },
                        }
                  }
                  blameRev={rowsOf}
                  workingTree={headIsCurrent && inHistory}
                  rowsOf={rowsOf}
                  onKeyDown={onFilesKeyDown}
                >
                  <FileTreeRows
                    tree={tree}
                    renderFile={(file, slot) => (
                      <button
                        type="button"
                        data-path={file.path}
                        aria-current={effectivePath === file.path || undefined}
                        className={cn(
                          "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs",
                          effectivePath === file.path
                            ? "bg-accent text-accent-foreground"
                            : "hover:bg-muted/60",
                        )}
                        style={slot.style}
                        onClick={() => setSelectedPath(file.path)}
                        onMouseEnter={() =>
                          hoverPrefetch(() => prefetchFileDiff(hash, file.path))
                        }
                      >
                        <FileRowPath
                          path={file.path}
                          tree={slot.tree}
                          className="flex-1 font-mono"
                        />
                        <DiffStat
                          added={file.added}
                          deleted={file.deleted}
                          isBinary={file.isBinary}
                          binaryKind={file.binaryKind}
                        />
                      </button>
                    )}
                  />
                </FileRowActions>
              </ScrollArea>
            </DetailRail>
            <main
              ref={diffRegion}
              aria-busy={diffBusy}
              className={cn("min-w-0 flex-1", PLACEHOLDER_FADE, diffDim)}
              // Move as well as enter: a pointer resting here while the commit
              // changes must still arm the new one before it reaches a line.
              onPointerEnter={armDiff}
              onPointerMove={armDiff}
              onFocusCapture={armDiff}
            >
              <FileSlots slots={diffSlots} target={diffTarget}>
                {(view) =>
                  view.kind === "file" ? (
                    // A new round's slot starts empty: re-targeted in place, its
                    // read would serve the diff from before the view was hidden.
                    <CommitFileDiffSlot
                      key={round}
                      repoPath={repoPath}
                      hash={hash}
                      renderedHash={renderedHash}
                      path={view.file}
                      enabled={diffEnabledFor(view.file)}
                      stale={stale}
                      comments={comments.data}
                      commentsReady={commentsReady}
                      mayPaintRendered={anchorsMatchDiff}
                      pinned={pins.pinned}
                      commentRefs={commentRefs}
                      providerKey={providerKey}
                      commentPatch={commentPatch}
                      reportRead={diffSlots.reportRead}
                    />
                  ) : (
                    <DiffPlaceholder message="Select a file to see its changes" />
                  )
                }
              </FileSlots>
            </main>
          </DetailRailRow>
        </div>

        {/* Mounted for every commit, rendering only where comments are supported:
          arrowing through history must not tear down its per-commit drafts. */}
        <CommitComments
          enabled={showComments}
          held={verdictHeld}
          repoPath={repoPath}
          sha={renderedHash}
          canComment={canCommentCommits}
          remoteLabel={remoteLabel}
          diffSections={commentPatch}
          // Only GitHub resolves a comment's line through the fetched patch, so only
          // GitHub has to wait for it; the others anchor by plain line and are always
          // ready.
          diffReady={providerKey !== "github" || commentPatch !== undefined}
          painted={painted}
          pins={pins}
          onSelectFile={selectFileFromComments}
          lens="origin"
          stale={stale}
          hostScrolls
        />

        <AmendForcePushDialog {...forcePushDialog} />
        <EditDatesDialog
          key={`edit-dates:${visitKey}`}
          repoPath={repoPath}
          target={editDates}
          onClose={() => setEditDates((t) => (t === editDates ? null : t))}
          // A change landing after the dialog was dismissed arms nothing.
          onDatesChanged={(_old, _new, closed) => {
            landOnActions.current = closed ? { repo: repoPath } : null;
          }}
          landFocus={() => {
            const trigger = actionsTrigger.current;
            if (
              landOnActions.current?.repo !== repoPath ||
              !trigger?.isConnected
            ) {
              return null;
            }
            landOnActions.current = null;
            return trigger;
          }}
        />
        <MergeParentDialog
          repoPath={repoPath}
          target={mergePick}
          openedIn={mergePick?.repo ?? null}
          onClose={() => setMergePick(null)}
        />
      </div>
      {/* Outside the content's aria-busy, which would withhold its live line. */}
      <CommitRemoteVerdictFooter
        gate={gate}
        onRemote={onRemote}
        remoteLabel={remoteLabel}
      />
    </>,
  );
}

/** One file's diff in the commit's pane slot: its own read, comment anchors and
 *  line composer, so a held slot paints only from what it settled with. */
function CommitFileDiffSlot({
  repoPath,
  hash,
  renderedHash,
  path,
  enabled,
  stale,
  comments,
  commentsReady,
  mayPaintRendered,
  pinned,
  commentRefs,
  providerKey,
  commentPatch,
  reportRead,
}: {
  repoPath: string;
  hash: string;
  /** The commit the header and `comments` describe, which lags `hash` while
   *  the selected commit's details are a placeholder. */
  renderedHash: string;
  path: string;
  enabled: boolean;
  /** The commit's details or file list are still the previous commit's. */
  stale: boolean;
  comments: CommitCommentOut[] | undefined;
  commentsReady: boolean;
  /** The diff may still be the rendered commit's (the header's selection
   *  hasn't moved past it with a settled file list). */
  mayPaintRendered: boolean;
  /** The host's open list edits, which draw no anchor here. */
  pinned: ReadonlySet<string>;
  commentRefs: MarkdownRefs | undefined;
  providerKey: ForgeProvider;
  /** GitHub's patch of the rendered commit, the list's too; undefined until
   *  read, and on every other forge. */
  commentPatch: DiffSections | undefined;
  reportRead: (read: SlotRead) => void;
}) {
  const diff = useCommitFileDiff(repoPath, hash, path, enabled);
  useSlotRead(reportRead, diff);
  // A placeholder anchors only when its content is this slot's last settled read
  // of the rendered commit's path: FileDiff echoes only the path, a placeholder
  // can be a settled read this slot never rendered, and other lines would
  // misplace its comments or duplicate ones the binary group lists.
  const [settledRead, setSettledRead] = useState<{
    hash: string;
    path: string;
    data: FileDiff;
  } | null>(null);
  if (
    !diff.isPlaceholderData &&
    diff.data !== undefined &&
    (settledRead?.hash !== hash ||
      settledRead.path !== path ||
      settledRead.data !== diff.data)
  )
    setSettledRead({ hash, path, data: diff.data });
  // A read of its own key is the rendered commit's only when the selection is:
  // a cached diff of the selected commit can answer, its fetch disabled, while
  // the header and comments are still the previous commit's.
  const diffIsRendered =
    (!diff.isPlaceholderData && hash === renderedHash) ||
    (settledRead?.hash === renderedHash &&
      settledRead.path === path &&
      sameDiffContent(settledRead.data, diff.data));
  // Whether the paint is the commit the comments name: the one gate for the
  // anchors and the pane's painted report, so the list never judges a comment
  // against another commit's patch.
  const paintsRendered = mayPaintRendered && diffIsRendered;
  const { anchors: lineAnchors, renderAnchor } = useCommitLineAnchors(
    comments,
    commentPatch,
    commentsReady && paintsRendered ? path : null,
    commentRefs,
    pinned,
  );
  // The diff query outlasts the commit's own stale window with the previous
  // FILE's diff, so the rendered lines can belong to another file or commit than
  // `hash`+`path`.
  const diffStale = stale || diff.isPlaceholderData;
  const widget = useMemo<LineWidget | undefined>(() => {
    if (!commentsReady) return undefined;
    // A line click while stale would address `hash` — the newly selected commit —
    // with a path and line read off the previous one's diff.
    if (diffStale) return undefined;
    // On GitHub the composer recovers its `position` from the FORGE diff; until
    // that read answers there is no patch, so every line would open the
    // composer disabled with "This line isn't in the commit's diff for this file"
    // — a reason that blames the line rather than the missing patch. So keep the
    // line numbers un-clickable (read-only diff) until the remote diff loads; the
    // whole-commit composer in the pane below still works. GitLab/Bitbucket anchor
    // by plain line and need no remote diff, so they're unaffected.
    if (providerKey === "github" && commentPatch === undefined)
      return undefined;
    return {
      enabled: true,
      render: ({ side, line, fromLine, onClose, rowsBehind }) => (
        <CommitLineComposer
          repoPath={repoPath}
          sha={hash}
          path={path}
          side={side}
          line={line}
          fromLine={fromLine}
          provider={providerKey}
          fileSection={commentPatch?.get(path)}
          onClose={onClose}
          lens="origin"
          rowsBehind={rowsBehind}
        />
      ),
    };
  }, [
    commentsReady,
    diffStale,
    path,
    repoPath,
    hash,
    providerKey,
    commentPatch,
  ]);
  const lineWidget = useSlotWidget(widget);
  return (
    <DiffSurface
      filePath={path}
      diff={diff}
      repoPath={repoPath}
      imageRevs={{ old: `${hash}~1`, new: hash }}
      contentRevs={{ oldRev: `${hash}~1`, newRev: hash }}
      lineAnchors={lineAnchors}
      renderAnchor={renderAnchor}
      lineWidget={lineWidget}
      paintsOtherCommit={!paintsRendered}
      revealInScrollHost
    />
  );
}

/** The footer under a commit's comments. "Isn't on {remote} yet" renders only
 *  from this commit's own settled false, never a previous commit's held
 *  verdict; a failed check says it couldn't tell and offers Retry, unless a
 *  retained true already shows the comments, since a pushed commit doesn't
 *  become unpushed. */
function CommitRemoteVerdictFooter({
  gate,
  onRemote,
  remoteLabel,
}: {
  gate: boolean;
  onRemote: ReturnType<typeof useCommitOnRemote>;
  remoteLabel: string;
}) {
  const checkFailed = gate && onRemote.data !== true && refreshFailed(onRemote);
  return (
    <div className="shrink-0">
      {/* Always mounted, so a failure arising while shown is announced; its
          wrapper is the focus landing spot when Retry unmounts. */}
      <DegradedListNotice
        noun={remoteLabel}
        degraded={checkFailed}
        message={`Couldn't check whether this commit is on ${remoteLabel}.`}
        retryLabel={`Retry checking ${remoteLabel}`}
        onRetry={checkFailed ? () => void onRemote.refetch() : undefined}
        className="border-t px-4 py-2"
      />
      {/* The raw error gate keeps the claim from flashing back mid-Retry: a
          refetch over an errored read stays isError until it lands. A held
          placeholder is another commit's verdict, so it claims nothing. */}
      {gate &&
      onRemote.data === false &&
      !onRemote.isError &&
      !onRemote.isPlaceholderData ? (
        <p className="border-t px-4 py-2 text-xs text-muted-foreground">
          This commit isn't on {remoteLabel} yet — push it to comment.
        </p>
      ) : null}
    </div>
  );
}
