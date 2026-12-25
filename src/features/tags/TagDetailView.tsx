import {
  ArrowSquareOutIcon,
  DownloadSimpleIcon,
  TrashIcon,
  UploadSimpleIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Markdown } from "@/components/markdown/markdown";
import { hostedImagesFor } from "@/components/markdown/markdown-images";
import { MarkdownEditor } from "@/components/markdown-editor";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  SAVING_DISCARD_BODY,
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { useMentionCandidates } from "@/features/conversations/useMentionCandidates";
import { useFocusOnControlsSwap } from "@/features/diff/use-hidden-trigger-focus";
import { closeDialogFindOnEscape } from "@/features/find/dialog-find-escape";
import { useFindScope } from "@/features/find/use-find-scope";
import {
  checkoutDetachedConfirm,
  checkoutTagSuccessToast,
} from "@/features/history/commit-confirms";
import { PROMOTION_BLOCKS_CHECKOUT } from "@/features/repository/checkout-copy";
import { refuseWhilePublishing } from "@/features/repository/PublishPendingBanner";
import { presentError } from "@/lib/error-summary";
import { formatBytes } from "@/lib/format-bytes";
import { UPDATER_MANIFEST_NAME } from "@/lib/git/api";
import {
  forgeFeatureReady,
  forgeProbeReason,
  forgeProbeState,
  pendingWriteMatching,
  RELEASE_WRITES_FAMILY,
  type ReleaseWriteKind,
  releaseWriteTag,
  useCheckoutCommit,
  useDeleteLocalTag,
  useDeleteRelease,
  useDeleteReleaseAsset,
  useDeleteTagOnOrigin,
  useDownloadReleaseAsset,
  useEditRelease,
  useForgeStatus,
  usePendingRepoWrites,
  usePendingTagPushes,
  usePushTag,
  useReleaseDetails,
  useReleaseList,
  useRepoWriteAccess,
  useSyncUpdaterNotes,
  useTagList,
  useUploadReleaseAsset,
  writeAccessReason,
} from "@/lib/git/queries";
import { providerLabel } from "@/lib/git/types";
import {
  ACT_PENDING_REASON,
  isOfflineNow,
  pendingWriteReason,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { toastErrorFrom } from "@/lib/origin-toast";
import { useConfirm } from "@/lib/stores/confirm";
import { landedIn, refuseIfSwitched } from "@/lib/stores/notifications";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";
import { promotionBlocksCheckout } from "@/lib/stores/worktree-removal";
import { parseableDate } from "@/lib/time";
import { toastError } from "@/lib/toast";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { cn, PLACEHOLDER_FADE } from "@/lib/utils";
import { CreateReleaseDialog } from "./CreateReleaseDialog";
import { ReleaseNotesPane } from "./ReleaseNotesPane";
import { tagReleasePhase } from "./tag-detail-phase";

/** Every asset row's Delete holds while one row's delete runs (one shared
 *  mutation), so the line names the operation, not the pressed row's write. */
const ASSET_DELETE_PENDING_REASON = "Deleting an asset…";

/** The plain view's line while this tag's first release read runs, and the
 *  reason its dialog openers hold for it. */
const CHECKING_RELEASE_COPY = "Checking for a release…";

export function TagDetailView({
  repoPath,
  tag,
}: {
  repoPath: string;
  tag: string;
}) {
  const queryClient = useQueryClient();
  const gh = useForgeStatus(repoPath);
  // Release reads are provider-neutral; a tag with no release stays just a tag.
  const ghReady = forgeFeatureReady(gh.data, "releases");
  // Release WRITES are SHARED controls: `canWrite || forgeFeatureReady` keeps
  // GitHub's buttons up while forge-status is pending and positively enables a
  // ready GitLab repo. GitLab has no draft/pre-release/latest concepts, so those
  // toggles hide there (`isGitLab`), and its assets stay link-style rows.
  const provider = gh.data?.provider;
  const isGitLab = provider === "gitlab";
  const canWrite = provider !== "gitlab" && provider !== "bitbucket";
  const canManage = canWrite || forgeFeatureReady(gh.data, "releaseEdit");
  const canCreate = canWrite || forgeFeatureReady(gh.data, "releaseCreate");
  // Publishing a release is a repo write: an explicitly read-only viewer keeps
  // the buttons (disabled, with the reason). Releases are repo-wide — no lens.
  const writeAccess = useRepoWriteAccess(repoPath, undefined, !!provider);
  const writeReason = writeAccessReason(writeAccess.data);
  const writeBlocked = writeAccess.data?.canPush === false;
  // Remote release and tag writes hold offline rather than park — a parked publish,
  // delete or push lands whenever the connection returns, and a parked two-phase
  // save would latch the edit dialog open until then. Openers stay live.
  const offlineHold = useOfflineHold();
  const remoteLabel = providerLabel(provider);
  // Release notes autolink the same `@`/`#`/`!` references a comment does.
  // Releases are repo-wide, so the candidate lists come off origin.
  const mentions = useMentionCandidates({ repoPath, lens: "origin", provider });
  // Ask the provider for a release only when connected; otherwise it's just a tag.
  const release = useReleaseDetails(repoPath, ghReady ? tag : null);
  const tagList = useTagList(repoPath);
  const releaseList = useReleaseList(repoPath, ghReady);
  const editRelease = useEditRelease(repoPath);
  const syncUpdaterNotes = useSyncUpdaterNotes(repoPath);
  const deleteRelease = useDeleteRelease(repoPath);
  const uploadAsset = useUploadReleaseAsset(repoPath);
  const deleteAsset = useDeleteReleaseAsset(repoPath);
  const downloadAsset = useDownloadReleaseAsset(repoPath);
  const pushTag = usePushTag(repoPath);
  // Per tag from the cache: this view swaps tags without remounting, so the
  // observer would hold the next tag on this one's push, and a remount would
  // release it while the push still runs.
  const tagPush = usePendingTagPushes(repoPath).find((p) => p.tag === tag);
  const deleteLocalTag = useDeleteLocalTag(repoPath);
  const deleteTagOnOrigin = useDeleteTagOnOrigin(repoPath);
  // The tag and release writes, per tag from the cache for the same reason as
  // the push: another tag's write never holds this one.
  const releaseWrites = usePendingRepoWrites(RELEASE_WRITES_FAMILY, repoPath);
  const writeOnTag = (kind: ReleaseWriteKind) =>
    pendingWriteMatching(
      releaseWrites,
      kind,
      (v: unknown) => releaseWriteTag(v) === tag,
    ) !== undefined;
  const deleteTagPending =
    writeOnTag("delete-local-tag") || writeOnTag("delete-origin-tag");
  const editPending = writeOnTag("edit-release");
  const deleteReleasePending = writeOnTag("delete-release");
  const uploadPending = writeOnTag("upload-asset");
  const deleteAssetPending = writeOnTag("delete-asset");
  // Repo-wide by design: a checkout writes the one working tree, whichever tag
  // it started from.
  const checkout = useCheckoutCommit(repoPath);
  const selectTag = useUiStore((s) => s.selectTag);

  const [editOpen, setEditOpen] = useState(false);
  // The open editor's session: minted by the Edit opener, dropped by every close.
  // A plain save stays dismissible, so its settle closes only the session it was
  // submitted from. State, not a ref: the tag-switch reset below drops it in render.
  const [editSession, setEditSession] = useState<object | null>(null);
  const editSessionRef = useLatestRef(editSession);
  const [editTitle, setEditTitle] = useState("");
  const [editNotes, setEditNotes] = useState("");
  // The notes the open editor was seeded from: a save clears only notes the user
  // saw and emptied, never ones a refetch brought in after the dialog opened.
  const [editSeededNotes, setEditSeededNotes] = useState("");
  const [editPrerelease, setEditPrerelease] = useState(false);
  const [editLatest, setEditLatest] = useState(false);
  const [editSyncUpdater, setEditSyncUpdater] = useState(true);
  // The submitted decision, captured at submit. The live checkbox can't stand in for
  // it: phase 1's invalidation refetches the release mid-save, and a `latest.json`
  // that the clobber has momentarily deleted would flip the gate and drop the latch
  // while the upload is still running.
  const [syncArmed, setSyncArmed] = useState(false);
  // The session whose save is running, compare-and-cleared when it settles: a
  // token, since this view swaps tags without remounting.
  const [editSaving, setEditSaving] = useState<object | null>(null);
  // The session whose save last failed: it may have landed, so that session's
  // discard prompt stops promising the release keeps its text.
  const [editFailed, setEditFailed] = useState<object | null>(null);
  const editBaseline = useTextBaseline<"title" | "notes">();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [cleanupTag, setCleanupTag] = useState(false);
  const [createReleaseOpen, setCreateReleaseOpen] = useState(false);
  const [deleteTagOpen, setDeleteTagOpen] = useState(false);
  const [deleteTagRemote, setDeleteTagRemote] = useState(false);
  // Set once the plain view has painted for this tag: from then on the pane
  // waits for the release in place, never behind a skeleton.
  const [paintedLocal, setPaintedLocal] = useState(false);

  // A different tag must never inherit this one's dialogs or its typed release
  // edit (which would save into the new tag once its release loads) — a
  // render-time state adjustment, not an effect: this view swaps tags without
  // remounting.
  const tagKey = `${repoPath}#${tag}`;
  const [lastTagKey, setLastTagKey] = useState(tagKey);
  if (tagKey !== lastTagKey) {
    setLastTagKey(tagKey);
    setEditOpen(false);
    setEditSession(null);
    setEditTitle("");
    setEditNotes("");
    setEditSeededNotes("");
    setEditPrerelease(false);
    setEditLatest(false);
    setEditSyncUpdater(true);
    setSyncArmed(false);
    setEditSaving(null);
    setEditFailed(null);
    setDeleteOpen(false);
    setCleanupTag(false);
    setCreateReleaseOpen(false);
    setDeleteTagOpen(false);
    setDeleteTagRemote(false);
    setPaintedLocal(false);
  }
  // Live identity for write continuations: one started on a tag the user has
  // since left must not close or disarm the next tag's dialogs.
  const tagKeyRef = useLatestRef(tagKey);
  const isLiveTag = (startedFor: string) => startedFor === tagKeyRef.current;

  const onError = (e: unknown) => toastError(e);
  // The release view unmounts Create release without closing it, so the flag
  // retires once this tag has its own release — a render-time adjustment, so a
  // later reset can't reopen the dialog over a released tag.
  if (
    createReleaseOpen &&
    release.data !== undefined &&
    !release.isPlaceholderData
  )
    setCreateReleaseOpen(false);
  // Placeholder data is another tag's once this tag's read settles, or while
  // Create release is open (only ever over a plain tag, per the above and the
  // switch reset), covering a placeholder a reset can't clear (gc'd, reused).
  const rel =
    release.isPlaceholderData && (release.isFetched || createReleaseOpen)
      ? undefined
      : release.data;
  const tagInfo = tagList.data?.find((t) => t.name === tag);
  const listedRelease = (releaseList.data ?? []).find((r) => r.tagName === tag);
  const isLatest = listedRelease?.isLatest ?? false;
  // The release arm admits only a release named for this tag, but placeholder
  // data can still be one: this tag's older answer, served back after a reset
  // cleared its read. Every release write holds on it until the read settles.
  const relStale = rel !== undefined && release.isPlaceholderData;
  const staleDim = relStale && "opacity-80";
  // Why the rendered release can't be acted on at all — it gates DOWNLOAD too,
  // which a read-only viewer is otherwise free to use. Not-ready outranks stale
  // and never resolves on its own: a not-ready forge disables the query, which
  // goes on serving placeholder data, so "loading" would be a wait with no end.
  // Wording mirrors TagsPanel's release affordance, probe arm first.
  const probe = forgeProbeState(gh);
  const readReason = (() => {
    switch (true) {
      case probe !== null:
        return forgeProbeReason(probe, "manage this release");
      case !ghReady && isGitLab && Boolean(gh.data?.installed):
        return "Sign in with the GitLab CLI (glab) to manage this release.";
      case !ghReady && isGitLab:
        return "Install the GitLab CLI (glab) to manage this release.";
      case !ghReady:
        return "Connect this repository to GitHub or GitLab to manage this release.";
      case relStale:
        return "Loading this tag's release…";
      default:
        return null;
    }
  })();
  // Writes take the read-only viewer's reason ahead of those: theirs never lifts
  // either, and it's the one that still applies once the release is current.
  const blockReason = writeBlocked ? writeReason : readReason;
  // What a write's own trigger says: the block first, then offline.
  const writeHoldReason = blockReason ?? offlineHold;
  // A trigger whose own write is running names that first: the write is real,
  // and fails live rather than parks if the connection drops under it. A hook
  // shared by several triggers (the asset rows' one delete) passes copy that
  // doesn't claim the write as each button's own.
  const triggerReason = (pending: boolean, running = ACT_PENDING_REASON) =>
    pending ? running : writeHoldReason;
  const publishNote = (() => {
    switch (true) {
      case probe !== null:
        return forgeProbeReason(probe, "publish a release for this tag");
      case isGitLab && Boolean(gh.data?.installed):
        return "Sign in with the GitLab CLI (glab) to publish a release for this tag.";
      case isGitLab:
        return "Install the GitLab CLI (glab) to publish a release for this tag.";
      default:
        return "Connect this repository to GitHub or GitLab to publish a release for this tag.";
    }
  })();

  // The local view paints at once unless the release list already shows this
  // tag with a release; only this tag's own release (never another tag's
  // placeholder) reaches the release arm. `isFetched` keeps a post-404 refetch
  // from counting as a first load.
  const detailFirstLoad = release.isFetching && !release.isFetched;
  const { phase, checkingLine, errorLine, latchLocal } = tagReleasePhase({
    ghReady,
    listLoading: releaseList.isLoading,
    listHasRelease: listedRelease !== undefined,
    detailFirstLoad,
    detailFetching: release.isFetching,
    detailErrored: release.isError,
    heldRelease: rel !== undefined && rel.tagName === tag,
    createReleaseOpen,
    paintedLocal,
  });
  if (latchLocal && !paintedLocal) setPaintedLocal(true);

  // An armed sync makes Save two-phase; dismissing between the phases would fire the
  // manifest upload at a closed dialog, so the whole operation latches. A plain edit
  // (nothing armed) stays dismissible exactly as it always was. The own-save token
  // holds from the press, since the cache shows the write one notification late.
  const editOwnSave = editSaving !== null && editSaving === editSession;
  const savePending = editPending || writeOnTag("sync-updater") || editOwnSave;
  const saveLatched = syncArmed && savePending;
  // The "keeps its current" sentence holds only while nothing may change the
  // release under it: no failed save of this session, and no other save of the
  // release in flight (a token a tag switch dropped still shows in the cache).
  const editBodyless =
    (editFailed !== null && editFailed === editSession) ||
    (editSaving !== null && editSaving !== editSession) ||
    (editPending && !editOwnSave);
  // Above the early returns; open follows the dialog's render in the release arm.
  const editGuard = useDiscardGuard({
    open: editOpen && phase === "release" && rel !== undefined,
    isDirty: () =>
      !saveLatched &&
      editBaseline.changed({ title: editTitle, notes: editNotes }),
    prompt: {
      kind: "changes",
      body: editBodyless
        ? ""
        : "The release keeps its current title and notes.",
    },
    sendingBody: () => (editOwnSave ? SAVING_DISCARD_BODY : null),
    onOpenChange: (o) => {
      if (saveLatched) return;
      if (!o) setEditSession(null);
      setEditOpen(o);
    },
  });

  // The action bar belongs to the plain-tag arm alone.
  const tagBarRef = useRef<HTMLDivElement>(null);
  useToastClearance(tagBarRef, phase === "plain");
  // The Retry leaves the DOM when pressed (the checking line replaces it).
  const { hostRef, retryRef } = useRetryFocusRescue(errorLine);
  // Any arm can swap in under focus; the leaving arm's control drops it.
  const releaseRootRef = useRef<HTMLDivElement>(null);
  const plainRootRef = useRef<HTMLDivElement>(null);
  const skeletonRootRef = useRef<HTMLDivElement>(null);
  useFocusOnControlsSwap(phase === "release", releaseRootRef);
  useFocusOnControlsSwap(phase === "plain", plainRootRef);
  useFocusOnControlsSwap(phase === "skeleton", skeletonRootRef);
  const visitKey = useRepoVisitKey(repoPath);
  // The rendered tag lags the selection through a switch (a deferred value).
  const liveTagShown = useUiStore((s) => s.selectedTag?.tag === tag);
  const find = useFindScope({
    scopeKey: `${visitKey}:${tag}`,
    available: liveTagShown && phase === "release" && !relStale,
    rowPad: "px-4",
  });
  const findPaneRef = find.paneRef;
  const setReleaseRoot = useCallback(
    (node: HTMLDivElement | null) => {
      releaseRootRef.current = node;
      findPaneRef(node);
    },
    [findPaneRef],
  );
  if (phase === "skeleton") {
    return (
      <>
        {/* Outside the aria-busy subtree: busy suppresses descendant
            live-region announcements, and this box unmounts instead of
            flipping. */}
        <span role="status" className="sr-only">
          Loading release…
        </span>
        <div
          ref={skeletonRootRef}
          tabIndex={-1}
          aria-busy="true"
          className="space-y-3 p-4 outline-none"
        >
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-32 w-full" />
        </div>
      </>
    );
  }

  // Every mutation below awaits its continuation: react-query drops per-call
  // callbacks once the observer loses listeners, and this whole view hides with
  // its <Activity> tab while a write is still in flight.
  async function onUpload() {
    if (refuseWhileOffline()) return;
    const uploadIn = repoPath;
    const file = await openDialog({ multiple: false });
    // Again below the picker: the connection can drop while it is open.
    if (typeof file !== "string" || refuseWhileOffline()) return;
    if (refuseIfSwitched(uploadIn, "nothing was uploaded")) return;
    try {
      await uploadAsset.mutateAsync({ tag, filePath: file });
    } catch (e) {
      onError(e);
      return;
    }
    toast.success("Asset uploaded");
  }

  async function onDownload(assetName: string) {
    // Fresh `tag`, placeholder-derived name: two releases sharing an asset name
    // would silently fetch the wrong file.
    if (relStale) return;
    const downloadIn = repoPath;
    const dir = await openDialog({ directory: true });
    if (typeof dir !== "string") return;
    if (refuseIfSwitched(downloadIn, "nothing was downloaded")) return;
    try {
      await downloadAsset.mutateAsync({ tag, assetName, dir });
    } catch (e) {
      onError(e);
      return;
    }
    toast.success(`Downloaded ${assetName}`);
  }

  // Shared by both provider arms, which differ in what is actually lost: GitHub's
  // uploaded binary is gone for good, while a GitLab asset link can be re-added.
  async function onDeleteAsset(assetName: string, kind: "asset" | "link") {
    // The name comes off the rendered release, which may be an older answer
    // still settling, so refuse before the confirm can name a gone asset.
    if (relStale) return;
    const deleteIn = repoPath;
    const ok = await useConfirm.getState().ask({
      title: `Delete ${assetName}?`,
      body:
        kind === "asset"
          ? "Removes this asset from the release. This cannot be undone."
          : "Removes this link from the release.",
      confirmLabel: "Delete",
      confirmVariant: "destructive",
      holdOffline: true,
    });
    if (!ok || refuseWhileOffline()) return;
    if (refuseIfSwitched(deleteIn, "nothing was deleted")) return;
    try {
      await deleteAsset.mutateAsync({ tag, assetName });
    } catch (e) {
      onError(e);
      return;
    }
    toast.success("Asset deleted");
  }

  // Checking out a tag detaches HEAD exactly as checking out its commit does, so
  // it asks the History surface's question with the tag's name in it. The target
  // sha is read before the prompt, so a tag list refetched under the open dialog
  // can't redirect the checkout the user confirmed.
  async function onCheckout() {
    const target = tagInfo?.target;
    if (!target) return;
    const checkoutIn = repoPath;
    const ok = await useConfirm
      .getState()
      .ask(checkoutDetachedConfirm("tag", tag));
    if (!ok || refuseIfSwitched(checkoutIn, "nothing was checked out")) return;
    // Below the confirm: a promote can start while the prompt is open.
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    try {
      await checkout.mutateAsync(target);
    } catch (e) {
      toastErrorFrom(checkoutIn, e);
      return;
    }
    toast.success(checkoutTagSuccessToast(tag, landedIn(checkoutIn).away));
  }

  async function onPushTag() {
    if (tagPush || refuseWhileOffline()) return;
    if (refuseWhilePublishing(queryClient, repoPath)) return;
    const pushedIn = repoPath;
    try {
      await pushTag.mutateAsync(tag);
    } catch (e) {
      onError(e);
      return;
    }
    toast.success(`Pushed ${tag}${landedIn(pushedIn).away}`);
  }

  // `selectTag` is global — deselect only while THIS tag in THIS repo is still
  // the live selection (a delete can settle after the user switched away).
  function deselectIfStillHere() {
    const live = useUiStore.getState();
    if (live.repoPath === repoPath && live.selectedTag?.tag === tag)
      selectTag(null);
  }

  async function onDeleteTag() {
    // A press on a dialog still animating out after a switch to another tag
    // would delete that tag: only an open dialog deletes.
    if (!deleteTagOpen) return;
    // Only the remote arm is held: the local-only delete runs offline.
    if (deleteTagRemote && refuseWhileOffline()) return;
    if (deleteTagRemote && refuseWhilePublishing(queryClient, repoPath)) return;
    const startedFor = tagKey;
    const deletedIn = repoPath;
    try {
      await (deleteTagRemote ? deleteTagOnOrigin : deleteLocalTag).mutateAsync(
        tag,
      );
    } catch (e) {
      onError(e);
      if (isLiveTag(startedFor)) setDeleteTagOpen(false);
      return;
    }
    toast.success(`Deleted ${tag}${landedIn(deletedIn).away}`);
    if (isLiveTag(startedFor)) setDeleteTagOpen(false);
    deselectIfStillHere();
  }

  // ── Release view ───────────────────────────────────────────────────────────
  if (phase === "release" && rel !== undefined) {
    // The updater manifest is a GitHub-only Tauri asset, so the sync affordance only
    // makes sense on a release that actually ships one. Deliberately STRICTER than
    // the other release writes (`canManage` also opens on a ready GitLab repo):
    // there is no GitLab arm to fall back to here.
    const canSyncUpdater =
      canWrite && rel.assets.some((a) => a.name === UPDATER_MANIFEST_NAME);

    // Arrow consts, not declarations: only an expression created after the
    // narrowing keeps `rel` non-nullable inside the closure.
    const onPublish = async () => {
      // `prerelease` rides the rendered release's flag, so a stale one would
      // really flip the new release's state on the forge.
      if (relStale || refuseWhileOffline()) return;
      try {
        await editRelease.mutateAsync({
          tag,
          title: "",
          notes: "",
          prerelease: rel.isPrerelease,
          draft: false,
          // Omit --latest so GitHub applies its default (a newly published
          // stable release becomes Latest, like the web UI). A draft's isLatest
          // is structurally false — sending it here was the bug that stripped
          // Latest on publish.
          latest: undefined,
          clearNotes: false,
        });
      } catch (e) {
        onError(e);
        return;
      }
      toast.success("Published");
    };

    const saveEdit = async () => {
      // A press on a dialog still animating out after a switch to another tag
      // would write the reset fields to that release: only an open dialog saves.
      if (!editOpen) return;
      // `draft`/`latest` below are read off the rendered release at submit
      // time, so an older answer behind the open dialog holds the save. Enter in
      // a read-only field still submits the form past a held Save.
      if (savePending || relStale || refuseWhileOffline()) return;
      // Emptied notes clear the body only when the release had notes; either
      // way there's nothing to carry into the manifest, which keeps its notes.
      const syncManifest =
        canSyncUpdater && editSyncUpdater && !!editNotes.trim();
      setSyncArmed(syncManifest);
      // Every write past the first await answers to this tag: another tag's own
      // two-phase save may be armed by then, and dropping its latch mid-flight
      // would let that dialog close between the phases.
      const startedFor = tagKey;
      const saveIn = repoPath;
      const submitted = editSessionRef.current;
      const disarm = () => {
        if (isLiveTag(startedFor)) setSyncArmed(false);
      };
      const close = () => {
        if (isLiveTag(startedFor) && editSessionRef.current === submitted) {
          setEditSession(null);
          setEditOpen(false);
        }
      };
      setEditSaving(submitted);
      try {
        try {
          await editRelease.mutateAsync({
            tag,
            title: editTitle.trim(),
            notes: editNotes,
            prerelease: editPrerelease,
            draft: rel.isDraft,
            // Only round-trip Latest for published releases (real user intent on
            // an eligible release). A draft can't be Latest, so omit the flag and
            // let GitHub decide on publish.
            latest: rel.isDraft ? undefined : editLatest,
            // Compared with the seeded notes, not the live release body.
            clearNotes:
              editSeededNotes.trim() !== "" && editNotes.trim() === "",
          });
        } catch (e) {
          // The capture dies with the save it was taken for — phase 1 failing
          // means no phase 2 will ever consume it.
          disarm();
          // Only the shown session's failure: a dismissed one's must not drop
          // what the shown session recorded.
          if (editSessionRef.current === submitted) setEditFailed(submitted);
          onError(e);
          return;
        }
        if (!syncManifest) {
          disarm();
          toast.success("Release updated");
          close();
          return;
        }
        // The body edit has already landed, so a manifest failure is partial
        // state, not a failed save: close and disclose it — re-submitting would
        // only repeat the edit.
        try {
          // The connection can drop during phase 1; a manifest upload sent then
          // would park, so it takes the partial-state path below instead. Nothing
          // retries it, so the line says how to.
          if (isOfflineNow())
            throw new Error(
              "You were offline, so the manifest wasn't uploaded. Save the release again once you're back online to update it.",
            );
          // The upload builds from the live repo's options once the edit lands;
          // a switch or close during it takes the same partial-state path.
          const { live, away, closed } = landedIn(saveIn);
          if (!live)
            throw new Error(
              `You ${closed ? "closed the repository" : "switched repositories"}, so the manifest wasn't uploaded${away}. Save the release again to update it.`,
            );
          await syncUpdaterNotes.mutateAsync({ tag, notes: editNotes.trim() });
        } catch (err) {
          disarm();
          // Which stage failed decides what recovery is possible — only a failed
          // upload leaves a parked copy — so the summary stays arm-neutral and the
          // backend's own text (carried into Details by toastError) names the specifics.
          toastError(
            new Error(
              `Release updated, but the updater manifest may not have been.\n\n${presentError(err).fullText}`,
            ),
          );
          close();
          return;
        }
        disarm();
        toast.success("Release updated");
        close();
      } finally {
        setEditSaving((cur) => (cur === submitted ? null : cur));
      }
    };

    const onDeleteRelease = async () => {
      // A press on a dialog still animating out after a switch to another tag
      // would delete that tag's release: only an open dialog deletes.
      if (!deleteOpen) return;
      if (refuseWhileOffline()) return;
      const startedFor = tagKey;
      try {
        await deleteRelease.mutateAsync({ tag, cleanupTag });
      } catch (e) {
        onError(e);
        if (isLiveTag(startedFor)) setDeleteOpen(false);
        return;
      }
      toast.success("Release deleted");
      if (isLiveTag(startedFor)) setDeleteOpen(false);
      deselectIfStillHere();
    };

    return (
      <div
        ref={setReleaseRoot}
        tabIndex={-1}
        className="flex h-full flex-col outline-none"
        aria-busy={Boolean(staleDim)}
        onKeyDown={find.onPaneKeyDown}
      >
        <header className="space-y-2 border-b px-4 py-3">
          <div className="flex items-start gap-2">
            <h2
              className={cn("text-sm font-medium", PLACEHOLDER_FADE, staleDim)}
            >
              {rel.name || rel.tagName}
            </h2>
            <span className="flex-1" />
            {/* Publish only ever shows on GitHub (GitLab has no drafts). */}
            {canManage && (
              <>
                {rel.isDraft && (
                  <DisabledReasonButton
                    variant="outline"
                    size="xs"
                    disabled={
                      editPending || writeBlocked || relStale || !!offlineHold
                    }
                    reason={triggerReason(editPending)}
                    onClick={() => void onPublish()}
                  >
                    Publish
                  </DisabledReasonButton>
                )}
                <DisabledReasonButton
                  variant="outline"
                  size="xs"
                  disabled={writeBlocked || relStale}
                  reason={blockReason}
                  onClick={() => {
                    // The seed outlives the stale window — a dialog opened here
                    // would still save the previous release's text once it closes.
                    if (relStale) return;
                    setEditTitle(rel.name);
                    setEditNotes(rel.body);
                    setEditSeededNotes(rel.body);
                    editBaseline.mark({ title: rel.name, notes: rel.body });
                    setEditPrerelease(rel.isPrerelease);
                    setEditLatest(isLatest);
                    setEditSyncUpdater(true);
                    setSyncArmed(false);
                    setEditSession({});
                    setEditOpen(true);
                  }}
                >
                  Edit
                </DisabledReasonButton>
                <DisabledReasonButton
                  variant="outline"
                  size="xs"
                  disabled={writeBlocked || relStale}
                  reason={blockReason}
                  onClick={() => {
                    setCleanupTag(false);
                    setDeleteOpen(true);
                  }}
                >
                  Delete
                </DisabledReasonButton>
              </>
            )}
            {rel.url && (
              <Button
                variant="outline"
                size="xs"
                onClick={() => openExternalUrl(rel.url)}
                className="cursor-pointer"
              >
                <ArrowSquareOutIcon data-icon="inline-start" />
                {remoteLabel}
              </Button>
            )}
          </div>
          <div
            className={cn(
              "flex flex-wrap items-center gap-2 text-xs text-muted-foreground",
              PLACEHOLDER_FADE,
              staleDim,
            )}
          >
            <span className="font-mono">{rel.tagName}</span>
            {isLatest && <Badge variant="default">Latest</Badge>}
            {rel.isPrerelease && <Badge variant="secondary">Pre-release</Badge>}
            {rel.isDraft && <Badge variant="secondary">Draft</Badge>}
            {rel.author && <span>• {rel.author}</span>}
            {parseableDate(rel.publishedAt) && (
              <span>
                • released <RelativeTime date={rel.publishedAt} />
              </span>
            )}
          </div>
        </header>
        {find.bar}
        {/* overflow-hidden contains the content's natural height (vendored Root is
            `relative`-only) so long release notes can't leak a window scrollbar. */}
        <ScrollArea className="min-h-0 flex-1 overflow-hidden">
          <div
            ref={find.rootRef}
            className={cn("space-y-4 p-4", PLACEHOLDER_FADE, staleDim)}
          >
            {rel.body.trim() ? (
              <Markdown
                refs={mentions.refs}
                hostedImages={hostedImagesFor(
                  mentions.refs?.repoPath,
                  mentions.ghHost,
                )}
              >
                {rel.body}
              </Markdown>
            ) : (
              <p className="text-xs text-muted-foreground italic">
                No release notes.
              </p>
            )}

            <div className="space-y-1.5 border-t pt-3">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">
                  Assets ({rel.assets.length})
                </h3>
                <span className="flex-1" />
                {/* GitHub attaches a binary; GitLab uploads + links the file. */}
                {canManage && (
                  <DisabledReasonButton
                    variant="ghost"
                    size="xs"
                    disabled={
                      uploadPending || writeBlocked || relStale || !!offlineHold
                    }
                    reason={triggerReason(uploadPending)}
                    onClick={onUpload}
                  >
                    {uploadPending ? (
                      <Spinner data-icon="inline-start" />
                    ) : (
                      <UploadSimpleIcon data-icon="inline-start" />
                    )}
                    Upload
                  </DisabledReasonButton>
                )}
              </div>
              {rel.assets.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  No assets attached.
                </p>
              ) : (
                rel.assets.map((a) => (
                  <div key={a.name} className="flex items-center gap-2 text-xs">
                    <span
                      className="min-w-0 flex-1 truncate font-mono"
                      title={a.name}
                    >
                      {a.name}
                    </span>
                    {canWrite ? (
                      <>
                        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                          {formatBytes(a.size)} · {a.downloadCount} ↓
                        </span>
                        <DisabledReasonButton
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Download ${a.name}`}
                          disabled={relStale}
                          reason={readReason}
                          onClick={() => onDownload(a.name)}
                        >
                          <DownloadSimpleIcon />
                        </DisabledReasonButton>
                        <DisabledReasonButton
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Delete ${a.name}`}
                          disabled={
                            deleteAssetPending ||
                            writeBlocked ||
                            relStale ||
                            !!offlineHold
                          }
                          reason={triggerReason(
                            deleteAssetPending,
                            ASSET_DELETE_PENDING_REASON,
                          )}
                          className="text-muted-foreground"
                          onClick={() => onDeleteAsset(a.name, "asset")}
                        >
                          <TrashIcon />
                        </DisabledReasonButton>
                      </>
                    ) : (
                      // GitLab asset links carry no size/download count — open the
                      // link in the browser rather than show GitHub-style stats.
                      // Deleting the link is still offered once writes are ready.
                      <>
                        {a.url && (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Open ${a.name}`}
                            className="cursor-pointer"
                            onClick={() => openExternalUrl(a.url)}
                          >
                            <ArrowSquareOutIcon />
                          </Button>
                        )}
                        {canManage && (
                          <DisabledReasonButton
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Delete ${a.name}`}
                            disabled={
                              deleteAssetPending ||
                              writeBlocked ||
                              relStale ||
                              !!offlineHold
                            }
                            reason={triggerReason(
                              deleteAssetPending,
                              ASSET_DELETE_PENDING_REASON,
                            )}
                            className="text-muted-foreground"
                            onClick={() => onDeleteAsset(a.name, "link")}
                          >
                            <TrashIcon />
                          </DisabledReasonButton>
                        )}
                      </>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </ScrollArea>

        <Dialog open={editOpen} onOpenChange={editGuard.onOpenChange}>
          {/* A fixed height (not a cap): release bodies routinely run thousands of
              lines, so the notes editor claims the dialog's whole spare height. */}
          <DialogContent
            className="flex h-[85vh] flex-col sm:max-w-2xl"
            onKeyDown={closeDialogFindOnEscape}
          >
            <form
              className="flex min-h-0 flex-1 flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void saveEdit();
              }}
            >
              <DialogHeader>
                <DialogTitle>Edit release</DialogTitle>
                <DialogDescription>
                  Updates {tag} on {remoteLabel}.
                </DialogDescription>
              </DialogHeader>
              {/* Fields scroll; header and submit footer stay pinned. */}
              <ReleaseNotesPane open={editOpen} scopeKey={tagKey}>
                <Input
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  placeholder="Title"
                  readOnly={editOwnSave}
                />
                <div className="flex flex-1 flex-col">
                  <MarkdownEditor
                    aria-label="Release notes"
                    value={editNotes}
                    onChange={setEditNotes}
                    readOnly={editOwnSave}
                    placeholder="Notes…"
                    fill
                    // No `rows`/`resize-y` in fill mode: the explicit floor plus
                    // `flex-1` set the height, and a manual drag fights the flex
                    // sizing.
                    textareaClassName="min-h-24 font-mono"
                    searchable
                    mentions={mentions}
                    hostedImages={hostedImagesFor(
                      mentions.refs?.repoPath,
                      mentions.ghHost,
                    )}
                  />
                </div>
                {/* GitLab has neither pre-release nor a per-release latest flag. */}
                {!isGitLab && (
                  <div className="flex flex-wrap gap-x-6 gap-y-2">
                    <label className="flex cursor-pointer items-center gap-2 text-xs">
                      <Switch
                        checked={editPrerelease}
                        onCheckedChange={setEditPrerelease}
                      />
                      Pre-release
                    </label>
                    {/* Latest applies only to published releases — GitHub sets it on
                        publish and ignores it on a draft. Disable + explain in visible
                        helper text (a title on a disabled control never shows). */}
                    <div className="flex flex-col gap-1">
                      <label
                        className={`flex items-center gap-2 text-xs ${
                          rel.isDraft
                            ? "cursor-not-allowed opacity-60"
                            : "cursor-pointer"
                        }`}
                      >
                        <Switch
                          checked={rel.isDraft ? false : editLatest}
                          onCheckedChange={setEditLatest}
                          disabled={rel.isDraft}
                        />
                        Latest release
                      </label>
                      {rel.isDraft && (
                        <p className="text-muted-foreground text-[11px]">
                          GitHub sets Latest when the release is published —
                          this release will become Latest by default on publish.
                        </p>
                      )}
                    </div>
                  </div>
                )}
                {canSyncUpdater && (
                  <div className="flex flex-col gap-1">
                    <label
                      className={`flex items-center gap-2 text-xs ${
                        savePending
                          ? "cursor-not-allowed opacity-60"
                          : "cursor-pointer"
                      }`}
                    >
                      {/* Frozen while saving: toggling mid-flight would misreport the
                          state of a save whose decision was already captured. */}
                      <Checkbox
                        checked={editSyncUpdater}
                        disabled={savePending}
                        onCheckedChange={(c) => setEditSyncUpdater(c === true)}
                      />
                      Also update the updater manifest (latest.json)
                    </label>
                    <p className="text-muted-foreground text-[11px]">
                      Keeps the notes installed apps see on update in sync with
                      this edit.
                    </p>
                  </div>
                )}
              </ReleaseNotesPane>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saveLatched}
                  onClick={() => editGuard.requestClose()}
                >
                  Cancel
                </Button>
                {/* An in-flight save says so with the spinner, so only the
                    held arms carry a reason. */}
                <DisabledReasonButton
                  type="submit"
                  disabled={savePending || relStale || !!offlineHold}
                  reason={savePending ? null : writeHoldReason}
                >
                  {savePending && <Spinner data-icon="inline-start" />}
                  Save
                </DisabledReasonButton>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
          <DialogContent>
            <DialogHeader>
              {/* Labelled from the `tag` PROP, which is also what the delete
                  targets — the rendered release can be the previous tag's. */}
              <DialogTitle className="pr-8">Delete release {tag}?</DialogTitle>
              <DialogDescription>
                Removes the {remoteLabel} release. This cannot be undone.
              </DialogDescription>
            </DialogHeader>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={cleanupTag}
                onCheckedChange={(c) => setCleanupTag(c === true)}
              />
              Also delete the <span className="font-mono">{tag}</span> tag
            </label>
            <DialogFooter>
              <Button variant="outline" onClick={() => setDeleteOpen(false)}>
                Cancel
              </Button>
              <DisabledReasonButton
                variant="destructive"
                disabled={deleteReleasePending || relStale || !!offlineHold}
                reason={triggerReason(deleteReleasePending)}
                onClick={() => void onDeleteRelease()}
              >
                {deleteReleasePending && <Spinner data-icon="inline-start" />}
                Delete
              </DisabledReasonButton>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    );
  }

  // ── Plain tag view (no release) ────────────────────────────────────────────
  return (
    <div
      ref={(node) => {
        plainRootRef.current = node;
        hostRef(node);
      }}
      tabIndex={-1}
      className="flex h-full flex-col outline-none"
    >
      <header className="space-y-2 border-b px-4 py-3">
        <div className="flex items-start gap-2">
          <h2 className="font-mono text-sm font-medium">{tag}</h2>
          <span className="flex-1" />
          {/* Both dialog openers hold through the first release read: a release
              landing swaps in the release view, which would unmount the dialog. */}
          {ghReady && canCreate && (
            <DisabledReasonButton
              variant="outline"
              size="xs"
              disabled={writeBlocked || detailFirstLoad}
              reason={
                writeReason ??
                (detailFirstLoad ? CHECKING_RELEASE_COPY : undefined)
              }
              onClick={() => setCreateReleaseOpen(true)}
            >
              Create release
            </DisabledReasonButton>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {tagInfo?.annotated && <Badge variant="secondary">annotated</Badge>}
          {tagInfo?.target && (
            <span className="font-mono">{tagInfo.target.slice(0, 7)}</span>
          )}
          {tagInfo?.date && parseableDate(tagInfo.date) && (
            <span>
              • <RelativeTime date={tagInfo.date} />
            </span>
          )}
        </div>
      </header>
      <div className="min-h-0 flex-1 space-y-4 p-4">
        {tagInfo?.subject ? (
          <p className="text-sm">{tagInfo.subject}</p>
        ) : (
          <p className="text-xs text-muted-foreground italic">
            No description for this tag.
          </p>
        )}
        {!ghReady && (
          <p className="text-[11px] text-muted-foreground">{publishNote}</p>
        )}
        {/* Quiet by design: no live region, so nothing announces the wait or
            its end. */}
        {checkingLine && (
          <p className="text-[11px] text-muted-foreground">
            {CHECKING_RELEASE_COPY}
          </p>
        )}
        {errorLine && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <p>Couldn't load this tag's release.</p>
            <Button
              ref={retryRef}
              variant="ghost"
              size="xs"
              aria-label="Retry loading the release"
              className="cursor-pointer"
              onClick={() => void release.refetch()}
            >
              Retry
            </Button>
          </div>
        )}
      </div>
      <div
        ref={tagBarRef}
        className="flex flex-wrap items-center gap-2 border-t p-3"
      >
        <Button
          variant="outline"
          size="sm"
          disabled={!tagInfo?.target || checkout.isPending}
          onClick={onCheckout}
        >
          Checkout
        </Button>
        <DisabledReasonButton
          variant="outline"
          size="sm"
          disabled={!!tagPush || !!offlineHold}
          reason={
            tagPush
              ? pendingWriteReason(tagPush.paused, ACT_PENDING_REASON)
              : offlineHold
          }
          onClick={() => void onPushTag()}
        >
          Push tag
        </DisabledReasonButton>
        <span className="flex-1" />
        <DisabledReasonButton
          variant="outline"
          size="sm"
          disabled={detailFirstLoad}
          reason={detailFirstLoad ? CHECKING_RELEASE_COPY : undefined}
          onClick={() => {
            setDeleteTagRemote(false);
            setDeleteTagOpen(true);
          }}
        >
          Delete tag
        </DisabledReasonButton>
      </div>

      <CreateReleaseDialog
        repoPath={repoPath}
        open={createReleaseOpen}
        onOpenChange={setCreateReleaseOpen}
        initialTag={tag}
      />

      <Dialog open={deleteTagOpen} onOpenChange={setDeleteTagOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="pr-8">Delete tag {tag}?</DialogTitle>
            <DialogDescription>
              Deletes the local tag. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={deleteTagRemote}
              onCheckedChange={(c) => setDeleteTagRemote(c === true)}
            />
            Also delete it from <span className="font-mono">origin</span>
          </label>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTagOpen(false)}>
              Cancel
            </Button>
            {/* Held offline only while the remote arm is ticked; unticked, the
                local delete runs offline. */}
            <DisabledReasonButton
              variant="destructive"
              disabled={deleteTagPending || (deleteTagRemote && !!offlineHold)}
              reason={(() => {
                switch (true) {
                  case deleteTagPending:
                    return ACT_PENDING_REASON;
                  case deleteTagRemote:
                    return offlineHold;
                  default:
                    return undefined;
                }
              })()}
              onClick={() => void onDeleteTag()}
            >
              {deleteTagPending && <Spinner data-icon="inline-start" />}
              Delete
            </DisabledReasonButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
