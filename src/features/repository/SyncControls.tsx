import {
  ArrowDownIcon,
  ArrowsClockwiseIcon,
  ArrowUpIcon,
  CaretDownIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { useRelativeNow } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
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
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { useFocusOnControlsSwap } from "@/features/diff/use-hidden-trigger-focus";
import {
  forgeDetectForkPrForBranch,
  gitBranches,
  gitRemotePushUrl,
  gitRemoteUrl,
  type PullMode,
  type PushGuard,
} from "@/lib/git/api";
import {
  useAutoFetch,
  useFetchStatusStore,
  useLastFetchedAt,
} from "@/lib/git/auto-fetch";
import { upstreamBranchName } from "@/lib/git/push-tracking";
import {
  beginHeaderDetection,
  branchPushHoldItemReason,
  branchPushHoldReason,
  branchRewriteStatusOptions,
  carriesAllLocalCommits,
  endHeaderDetection,
  headerDetectionFor,
  refuseWhileBranchPushes,
  refuseWhilePushRuns,
  remoteBranchesOptions,
  repoStatusOptions,
  setHeaderDetectionRemote,
  useBranchRewriteStatus,
  useFetchRemote,
  useHardResetToCommit,
  useHeaderDetection,
  useKeptLocalHead,
  usePendingBranchPushes,
  usePendingPublishes,
  usePull,
  usePush,
  useRemoteBranches,
  useRemotes,
  useRepoStatus,
  useUpdateFromUpstream,
} from "@/lib/git/queries";
import { isSessionBranchName } from "@/lib/git/ref-name";
import type { BranchRewriteStatus, ForkPrMatch } from "@/lib/git/types";
import {
  bindingToAriaKeyshortcuts,
  formatBinding,
} from "@/lib/hotkeys/binding";
import { useEffectiveBindings, useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import {
  ACT_PENDING_REASON,
  OFFLINE_ITEM_REASON,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { slugFromRemoteUrl } from "@/lib/repo-lens/queries";
import { useSettings } from "@/lib/settings/queries";
import { type ConfirmRequest, useConfirm } from "@/lib/stores/confirm";
import {
  landedIn,
  originNoteFor,
  refuseIfSwitched,
} from "@/lib/stores/notifications";
import {
  promotionBlocksCheckout,
  useWorktreeRemovals,
} from "@/lib/stores/worktree-removal";
import { formatRelativeTime } from "@/lib/time";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import {
  type PushOutcome,
  presenceUnderUrls,
  publishUpdatesForkPr,
  pushOutcome,
  pushSuccessCopy,
  pushWouldCreate,
  remoteHasBranch,
  visibilityApplies,
  willCreateOnRemote,
  willPublish,
} from "./branch-sync-state";
import { PROMOTION_BLOCKS_CHECKOUT } from "./checkout-copy";
import { ForkPrPublishGuard } from "./ForkPrPublishGuard";
import { refuseWhilePublishing } from "./PublishPendingBanner";
import {
  PublishRepoControl,
  publishPendingReason,
  usePublishProviders,
} from "./PublishRepoControl";
import {
  askPublishConfirm,
  noticeLateForkMatch,
  PUBLISH_FORK_CHECK_BOUND_MS,
  PUBLISH_FORK_CHECK_NOTE,
  PUBLISH_FORK_CHECK_REASON,
  recordedVisibility,
  useCloseSettled,
  withdrawPublishConfirm,
} from "./publish-confirm";
import { statusReadFailed } from "./StatusReadError";
import {
  deriveSyncControls,
  forceConfirmKeptBranch,
  headFacts,
  keptLocalReason,
  type MismatchMenu,
  type MismatchMenuItem,
  rowPushTarget,
  SYNC_BUSY_REASON,
  sessionBranchPushReason,
} from "./sync-controls-state";
import { usePullDropGuard } from "./usePullDropGuard";
import { useStashReapplyRecovery } from "./useStashReapplyRecovery";

/** What a force push fell back to, for the guarantees weaker than the intended
 *  `--force-with-lease --force-if-includes` pair. TOTAL on purpose: a new
 *  `PushGuard` variant has to fail the typecheck here rather than ship the bare
 *  "Force pushed" this table exists to stop overclaiming. Same two reasons the
 *  MCP `force_push` tool reports (mcp_server/write_git.rs) — keep the wording in
 *  step. */
const FORCE_PUSH_DEGRADED: Record<PushGuard, string | undefined> = {
  // The intended pair is what the plain confirmation already means.
  leaseAndIncludes: undefined,
  leaseOnlyOldGit:
    "Protected by the lease alone: this Git predates --force-if-includes.",
  leaseOnlyNoReflog:
    "Protected by the lease alone: the branch has no reflog for --force-if-includes to check.",
  // GUI-only: the MCP force_push core never returns it, so it has no twin there.
  leasePinnedNoTrackingReflog:
    "Protected by a lease on the remote tip from your last fetch: this clone has no fetch history for --force-if-includes to check.",
};

/** Reset to upstream's refusals when the confirm-time re-read no longer matches
 *  what the menu offered: the upstream tip moved, the branch itself did, or the
 *  read couldn't prove the upstream still carries every commit. KEEP IN STEP:
 *  BranchSwitcher's twins name the branch menu instead of the Pull menu
 *  (pinned by scripts/head-watcher.test.mjs). */
const UPSTREAM_MOVED_NOTICE = (upstream: string) =>
  `${upstream} moved since you opened this, so nothing was reset. Reopen the Pull menu to see where it stands now.`;
const LOCAL_MOVED_NOTICE = (branch: string) =>
  `${branch} changed since you opened this, so nothing was reset. Reopen the Pull menu to see where it stands now.`;
const UNCONFIRMED_NOTICE = (upstream: string, branch: string) =>
  `Couldn't confirm that ${upstream} still has every commit on ${branch}, so nothing was reset. Reopen the Pull menu to check again.`;

/** doPush's per-call extras: the publish's explicit remote, and the tip a force
 *  push's confirm showed (sent as its `expectedHead` pin). */
type DoPushOpts = { remote?: string; expectedHead?: string };

export function SyncControls({ repoPath }: { repoPath: string }) {
  const status = useRepoStatus(repoPath);
  const remotes = useRemotes(repoPath);
  const settings = useSettings();
  const fetchRemote = useFetchRemote(repoPath);
  // Auto-fetch runs on its own instance, so it never holds the manual controls:
  // a push pressed during one queues behind it on the backend's network lock.
  const autoFetch = useFetchRemote(repoPath);
  const removals = useWorktreeRemovals(repoPath);
  const pull = usePull(repoPath);
  const push = usePush(repoPath);
  const queryClient = useQueryClient();
  // This repo's pushes in flight, read from the cache: the observer goes idle at
  // a repo switch and never re-attaches, so a switch back mid-push would read
  // idle. The bar's own pushes are tagged `source: "header"`.
  const pendingPushes = usePendingBranchPushes(repoPath);
  const headerPushPending = pendingPushes.some((p) => p.fromHeader);
  // A push started elsewhere (the branch dropdown, a fork guard) holds the same
  // network lock, so the bar's network controls wait on it too; only the bar's
  // own pushes turn its Push spinner.
  const otherPushes = pendingPushes.filter((p) => !p.fromHeader);
  const otherPushRunning = otherPushes.length > 0;
  const otherPushPaused = otherPushes.some((p) => p.paused);
  const otherPushReason = branchPushHoldReason(otherPushPaused);
  const updateUpstream = useUpdateFromUpstream(repoPath);
  const recovery = useStashReapplyRecovery(repoPath);
  // Shares that recovery: a decided re-run can still hit a dirty tree, and one
  // stash prompt on this surface is the whole point of handing it down.
  // The Pull options menu, controlled so a prompt asked from one of its items
  // waits for its close (and focus return) to settle first.
  const [pullMenuOpen, setPullMenuOpen] = useState(false);
  const pullMenuClose = useCloseSettled(pullMenuOpen);
  const pullDropGuard = usePullDropGuard(
    repoPath,
    recovery,
    pullMenuClose.waitClosed,
  );
  // Read only from async continuations, never in render.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const markFetched = useFetchStatusStore((s) => s.markFetched);
  const lastFetchedAt = useLastFetchedAt(repoPath);
  // Effective bindings drive the discoverability hints on the sync buttons:
  // the formatted combo is appended to each button's tooltip, and its ARIA
  // form goes on `aria-keyshortcuts`. `null` = user explicitly unbound → no
  // hint. These respect Settings → Keyboard rebindings for free.
  const bindings = useEffectiveBindings();
  // The force-push confirm, holding the branch its divergence verdict was
  // measured on, that branch's upstream and its tip, so a HEAD move never
  // retitles the dialog. A closed confirm keeps its capture so the exit
  // transition still shows it.
  const [forceConfirm, setForceConfirm] = useState<{
    branch: string | null;
    upstream: string | null;
    tip: string | null;
    open: boolean;
  } | null>(null);
  const closeForceConfirm = () =>
    setForceConfirm((c) => c && { ...c, open: false });
  // The live confirm, readable after confirmForcePush's status read: a cancel or
  // reopen during the read replaces the object, which the identity check sees.
  const forceConfirmRef = useRef(forceConfirm);
  useEffect(() => {
    forceConfirmRef.current = forceConfirm;
  }, [forceConfirm]);
  // Set while a confirm's status read is in flight: the ref makes a second click
  // a synchronous no-op, the state holds the act button visibly.
  const forceChecking = useRef(false);
  const [forceReading, setForceReading] = useState(false);
  // The publish intercepted by the fork-PR guard. The branch is captured at
  // click time and travels with the match, so the dialog can only ever push the
  // branch the detection ran for. Each open carries its own `repo` and a
  // `token` that keys the guard, so every open is a fresh instance whose
  // repoPath never changes: its `usePush` stays on that repo (an in-flight
  // mutation keeps those options through an unmount), and a closed open's late
  // continuation can't close a newer one. A closed open stays mounted only for
  // the dialog's exit transition and closed-state render; the next open, or
  // the no-origin arm, unmounts it.
  const [forkGuard, setForkGuard] = useState<{
    token: number;
    repo: string;
    match: ForkPrMatch;
    branch: string;
    /** The remote the publish goes to, as the guard names it. */
    destination: string;
    open: boolean;
  } | null>(null);
  const forkGuardSeq = useRef(0);
  const closeForkGuard = (token: number) =>
    setForkGuard((g) => (g?.token === token ? { ...g, open: false } : g));
  // Publish presses still deciding, counted per repo: each holds its own repo's
  // Push and no other, from the press until its prompt, guard, return or
  // fork-PR check settle, so a switch mid-decision neither holds the new repo
  // nor releases the old one early. The ref mirrors the map for
  // fire-time reads in handlers (render reads the state); both are written
  // together, only through `shiftDetections`.
  const [detections, setDetections] = useState<
    Readonly<Record<string, number>>
  >({});
  const detectionsRef = useRef<Readonly<Record<string, number>>>({});
  const shiftDetections = (repo: string, by: 1 | -1) => {
    const n = (detectionsRef.current[repo] ?? 0) + by;
    const next = { ...detectionsRef.current, [repo]: n };
    if (n <= 0) delete next[repo];
    detectionsRef.current = next;
    setDetections(next);
  };
  // The store entry outlives an unmount, so a remounted bar still holds Push
  // while an earlier instance's press is deciding.
  const storedDetection = useHeaderDetection(repoPath);
  const detecting = (detections[repoPath] ?? 0) > 0 || storedDetection !== null;
  // The mismatch Push menu, controlled so the push hotkey and the palette open
  // it too. Its destinations are pinned when it opens, with the repo they belong
  // to: a status poll under the open menu can't change what a click pushes.
  const [pushMenuOpen, setPushMenuOpen] = useState(false);
  const pushMenuClose = useCloseSettled(pushMenuOpen);
  // The publish prompt this bar asked last, so it withdraws only its own.
  const publishAsk = useRef<ConfirmRequest | null>(null);
  const [pushMenuCapture, setPushMenuCapture] = useState<{
    repo: string;
    menu: MismatchMenu;
  } | null>(null);
  // This component survives repo switches (RepoHeader mounts unkeyed), so both
  // confirm dialogs close in the render that switches. Left open, the force
  // confirm would force-push the live HEAD on the old repo's divergence
  // verdict, and the fork guard would offer a push for a repository the user
  // has left (defense in depth beside its per-open pin). Reset in render: an
  // effect would paint them open first. The Push menu closes with them.
  const [dialogsRepo, setDialogsRepo] = useState(repoPath);
  if (dialogsRepo !== repoPath) {
    setDialogsRepo(repoPath);
    setForceConfirm((c) => c && { ...c, open: false });
    setForkGuard((g) => g && { ...g, open: false });
    setPushMenuOpen(false);
  }

  // Data, never isPending/isFetching: undefined means unknown for THIS repo
  // (the reads carry no placeholder), and a refetch must not re-hold the bar.
  const head = status.data?.branch;
  const { diverged, detached } = headFacts(head);
  // Only a diverged branch has anything to classify, so the probe (several
  // rev-list spawns) never runs on the ordinary in-sync path.
  const rewrite = useBranchRewriteStatus(repoPath, head?.name ?? null, {
    enabled: diverged && !detached,
  });
  // `isFetching` matters as much as `diverged`: a repo-wide invalidation keeps
  // serving the previous answer while the refetch is in flight, and that answer
  // is the evidence a destructive confirm would quote.
  const rewriteData =
    diverged && !rewrite.isFetching ? rewrite.data : undefined;
  // While the probe re-reads, the merge and reset rows hold in place rather than
  // act on (or vanish over) an answer that may no longer stand.
  const rewriteChecking = diverged && !detached && rewrite.isFetching;
  // The reflog verdict ALONE matches ordinary divergence too; only paired with
  // "no local commit lacks a patch-twin upstream" does it describe an upstream
  // that already carries this branch's work — and offering a reset while unique
  // work exists would destroy it.
  const remoteRebased = carriesAllLocalCommits(rewriteData);
  // Patch twins upstream AND commits without one: a reset would destroy the
  // latter, a merge would re-import the former beside the copies already there.
  // `patchEqual > 0` is strong evidence, not proof — two sides can apply the same
  // patch independently, or cherry-pick both ways, with no rewrite involved. This
  // arm only WITHHOLDS the merge, so its failure direction is inaction.
  const mixedRewrite =
    rewriteData?.remoteRewritten === true &&
    rewriteData.localOnly > 0 &&
    rewriteData.patchEqual > 0;
  // Commits a force push would keep and a reset would drop. This is NOT
  // rewrite-proof on its own — it counts the same under ordinary divergence,
  // where the advice it carries is equally correct.
  const localAtRisk =
    rewriteData?.remoteRewritten === true ? rewriteData.localOnly : 0;
  // True only where the status actually measured commits on the other side.
  const remoteAhead = rewriteData?.remoteOnly ?? 0;
  const hardReset = useHardResetToCommit(repoPath);
  const ownBusy =
    fetchRemote.isPending ||
    pull.isPending ||
    headerPushPending ||
    updateUpstream.isPending ||
    hardReset.isPending ||
    recovery.pending ||
    pullDropGuard.pending;
  const busy = ownBusy || otherPushRunning;
  const onError = (e: unknown) => toastError(e);
  // Every network arm here (fetch, pull, push, update from upstream) holds
  // offline rather than park: a parked push or force push would land whenever
  // the connection returns. Reset to upstream is local and stays live.
  const offlineHold = useOfflineHold();
  const offlineSuffix = offlineHold ? ` (${OFFLINE_ITEM_REASON})` : "";
  // Says whether publishing under the new name would land on a branch the last
  // fetch already saw there. Read only while the mismatch menu is open, as the
  // hook's doc requires; a disabled query still serves the warm-up's cached list,
  // so a list still refreshing at open can relabel that item once.
  const remoteBranches = useRemoteBranches(
    repoPath,
    pushMenuOpen && head?.pushNameMismatch === true,
  );
  const remoteNewExists =
    remoteBranches.data?.some(
      (r) => r.remote === head?.upstreamRemote && r.name === head?.name,
    ) ?? false;
  // HEAD's Keep local mark, from its branch-list row (no extra status read). A
  // stale or unloaded list leaves Push live; Rust refuses the push.
  const keptHead = useKeptLocalHead(repoPath);
  // Sticky failure predicates, never `isError`: a never-loaded query that errored
  // goes back to pending on every refetch, which would flip the reason per poll.
  const syncInput = {
    head,
    statusError: statusReadFailed(status),
    remotes: remotes.data,
    remotesError: remotes.data === undefined && remotes.errorUpdateCount > 0,
    busy,
    // Held only by another surface's push, the bar names that push.
    busyReason: ownBusy ? SYNC_BUSY_REASON : otherPushReason,
    offlineHold,
    remoteRebased,
    mixedRewrite,
    localAtRisk,
    remoteNewExists,
    keptLocal: keptHead !== null && keptHead === head?.name,
    sessionHead: !!head?.name && isSessionBranchName(head.name),
  };
  const sync = deriveSyncControls(syncInput);
  // A fork-PR check holds Push alone, at both of its render sites; derive's own
  // holds outrank the check's reason, so a pull alongside one names the sync.
  const pushHold =
    detecting && !sync.push.disabled
      ? { disabled: true, reason: PUBLISH_FORK_CHECK_REASON }
      : sync.push;
  // The hotkeys follow the bar's OWN holds, so a press during another surface's
  // push reaches its fire-time refusal instead of doing nothing.
  const hotkeys = deriveSyncControls({ ...syncInput, busy: ownBusy }).hotkeys;
  // The menu's trigger unmounts when the mismatch clears, closing the menu with
  // it; a menu left "open" would reappear by itself the next time it mounts.
  if (pushMenuOpen && !sync.mismatchMenu) setPushMenuOpen(false);
  const {
    noOrigin,
    hasOrigin,
    hasUpstream,
    canUpdateUpstream,
    aheadCount,
    behindCount,
    pushLabel,
    pullDescription,
    pushDescription,
  } = sync;
  // No `origin` (a repo created locally) means Publish instead of the cluster.
  // Every provider adds `origin` before its push, so the arm, its providers probe
  // and its focus rescue also hold while this repo's publish runs, until it settles.
  const publishPending = usePendingPublishes(repoPath).length > 0;
  const publishArm = noOrigin || publishPending;
  const publish = usePublishProviders(repoPath, publishArm);
  // The cluster ↔ Publish swap unmounts whichever control held focus, and a
  // settle onto 2+ providers swaps Publish's button for the dropdown's trigger.
  const controlsRef = useRef<HTMLDivElement>(null);
  useFocusOnControlsSwap(publishArm, controlsRef);
  useFocusOnControlsSwap(publish.providers.length >= 2, controlsRef);
  // The plain Push button and the mismatch menu's trigger swap whenever the
  // mismatch flips (a successful publish retracks the branch), so focus lands on
  // whichever push control replaced the one that held it.
  const pushControlRef = useRef<HTMLButtonElement>(null);
  useFocusOnControlsSwap(sync.mismatch, pushControlRef);

  // One entry point for every fetch — manual (button/hotkey) and automatic —
  // so a successful fetch always records its freshness. Auto-fetches stay quiet
  // (a failed background fetch just retries next tick).
  async function doFetch(silent: boolean) {
    // Auto-fetch carries its own connectivity gate (auto-fetch.ts), and waits out
    // a push through `busy` without a word.
    if (!silent && (refuseWhileOffline() || refuseWhilePushing())) return;
    const run = silent ? autoFetch : fetchRemote;
    try {
      await run.mutateAsync(undefined);
      markFetched(repoPath);
    } catch (e) {
      if (!silent) onError(e);
    }
  }

  // Opt-out periodic background fetch (Settings → General), on its own mutation;
  // the Fetch spinner still covers it. Ticks skip while a worktree removal runs,
  // and while this repo's publish runs (its `origin` appears before the push).
  useAutoFetch({
    repoPath,
    enabled: settings.data?.autoFetch ?? false,
    intervalMs: Number(settings.data?.autoFetchInterval ?? "10") * 60_000,
    hasOrigin,
    busy: busy || autoFetch.isPending || removals.length > 0 || publishPending,
    fetch: () => void doFetch(true),
  });

  // The Fetch tooltip is a plain attribute string, so the shared clock has to be
  // threaded in by hand — `<RelativeTime>` can't render there. It also keeps the
  // time honest while the window sits idle (the status poll only re-renders on
  // change).
  const now = useRelativeNow();

  // The live branch name, readable after an await: a handler's closure still
  // holds the `head` of the render that created it, which can't tell whether
  // HEAD moved during an async round-trip.
  const headNameRef = useRef(head?.name);
  useEffect(() => {
    headNameRef.current = head?.name;
  }, [head?.name]);
  // The HEAD push's branch pin, from the status of the press: `HEAD` only for a
  // status that answered detached, none while it is unread or names no branch.
  const headPin = (() => {
    if (head === undefined) return undefined;
    if (head.detached) return "HEAD";
    return head.name ?? undefined;
  })();

  const fetchTitle =
    lastFetchedAt === undefined
      ? "Fetch from origin"
      : `Last fetched ${formatRelativeTime(new Date(lastFetchedAt).toISOString(), now)}`;

  // One wording for the refusal, shared by the disabled menu item and the tooltip
  // the branch menu shows for the same shape.
  const mergeDuplicatesReason = `${head?.upstream} already carries these changes under different ids — a merge would duplicate them. Use Pull with rebase.`;

  // Pull with merge, checking FIRST: while the probe re-reads, the duplicate
  // guard has no answer to stand on.
  const mergeArm = ((): "checking" | "duplicates" | "offline" | "ready" => {
    switch (true) {
      case rewriteChecking:
        return "checking";
      case mixedRewrite:
        return "duplicates";
      case !!offlineHold:
        return "offline";
      default:
        return "ready";
    }
  })();
  const pullWithMerge: Record<
    typeof mergeArm,
    { label: string; disabled: boolean; title?: string }
  > = {
    checking: {
      label: "Pull with merge (checking the remote…)",
      disabled: true,
    },
    duplicates: {
      label: `Pull with merge (${head?.upstream} already carries these changes under different ids)`,
      disabled: true,
      title: mergeDuplicatesReason,
    },
    offline: { label: `Pull with merge${offlineSuffix}`, disabled: true },
    ready: { label: "Pull with merge", disabled: false },
  };
  const mergeRow = pullWithMerge[mergeArm];

  // Tooltip = the button's description (or its bare label when synced +
  // undefined) with the effective shortcut appended, e.g. "Push (Ctrl+P)".
  // When the action is explicitly unbound (null), the title stays exactly
  // today's value — the raw description, possibly undefined. `aria-keyshortcuts`
  // carries the shortcut on the proper ARIA channel so it stays OUT of each
  // button's accessible name — for Push/Pull that name is the description-only
  // `aria-label`; Fetch pins its own to the same word as its visible label,
  // because a narrow header hides that label and the volatile "Last fetched …"
  // title would otherwise become the name. Omitted when unbound.
  const pushBinding = bindings.get("push") ?? null;
  const pullBinding = bindings.get("pull") ?? null;
  const fetchBinding = bindings.get("fetch") ?? null;
  const pushTitle =
    pushBinding === null
      ? pushDescription
      : `${sync.pushName} (${formatBinding(pushBinding)})`;
  const pullTitle =
    pullBinding === null
      ? pullDescription
      : `${sync.pullName} (${formatBinding(pullBinding)})`;
  const fetchHintTitle =
    fetchBinding === null
      ? fetchTitle
      : `${fetchTitle} (${formatBinding(fetchBinding)})`;
  const pushKeyshortcuts =
    pushBinding === null ? undefined : bindingToAriaKeyshortcuts(pushBinding);
  const pullKeyshortcuts =
    pullBinding === null ? undefined : bindingToAriaKeyshortcuts(pullBinding);
  const fetchKeyshortcuts =
    fetchBinding === null ? undefined : bindingToAriaKeyshortcuts(fetchBinding);

  // The plain-success toast for a pull: ff-only stays silent (the counts on the
  // buttons already tell the story), the reconciling modes name what they did.
  function pullSuccessMessage(mode: PullMode): string | undefined {
    if (mode === "rebase") return "Pulled with rebase";
    if (mode === "merge") return "Pulled with merge";
    return undefined;
  }

  // Two refusals a pull can recover from, in the order they can occur. The
  // fork-point guard runs before git touches the tree, so it is asked first; the
  // dirty-tree recovery only ever sees refusals from the run itself. Every other
  // error keeps its normal toast. Both are triggered by the refusal, never
  // pre-flighted.
  async function doPull(mode: PullMode) {
    // The Pull menu can be open from before a push started.
    if (refuseWhileOffline() || refuseWhilePushing()) return;
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    const plain = pullSuccessMessage(mode);
    const pulledIn = repoPath;
    try {
      await pull.mutateAsync(mode);
      if (plain) toast.success(plain);
    } catch (e) {
      // These controls survive a repo switch, so a refusal from a repo the user
      // has left (or one settling after an unmount) only toasts, naming its
      // repo: its dialogs would open under the live repo, and act on it with
      // the old one's SHAs.
      const originNote = originNoteFor(pulledIn);
      if (originNote) {
        toastErrorWithNote(e, originNote);
        return;
      }
      if (!mounted.current) {
        onError(e);
        return;
      }
      if (pullDropGuard.handleError(e)) return;
      const taken = recovery.handleError(e, {
        operationLabel: "pull",
        reappliedMessage: "Pulled and reapplied your changes.",
        // ff-only has no ordinary success toast, but a recovery the user ran
        // deliberately still has to confirm itself.
        plainMessage: plain ?? "Pulled.",
        run: { op: "pull", mode },
        // The retried pull re-runs the fork-point guard before it stashes, so
        // a rebase pull can raise the decision here too.
        onUnhandledError: pullDropGuard.handleRecoveryError,
      });
      if (!taken) onError(e);
    }
  }

  // Sync the current branch with the fork's upstream: fetch upstream, resolve
  // its default branch, then fast-forward or merge. Honest terminal toast per
  // outcome; a conflicting merge rejects and the conflict banner takes over
  // (its error still toasts). No auto-push — Push lights up on its own.
  async function doUpdateFromUpstream() {
    if (refuseWhileOffline() || refuseWhilePushing()) return;
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    const updatedIn = repoPath;
    let outcome:
      | Awaited<ReturnType<typeof updateUpstream.mutateAsync>>
      | undefined;
    try {
      outcome = await updateUpstream.mutateAsync(undefined);
    } catch (e) {
      onError(e);
    }
    if (outcome === undefined) return;
    const originNote = originNoteFor(updatedIn);
    const ref = `upstream/${outcome.branch}`;
    if (outcome.kind === "up-to-date") {
      toast.success(`Already up to date with ${ref}.`);
    } else if (outcome.kind === "fast-forwarded") {
      toast.success(`Fast-forwarded to ${ref}.`);
    } else if (
      outcome.kind === "dirty-blocked" &&
      (!mounted.current || originNote !== undefined)
    ) {
      // Unmounted mid-update, or the user has left this repo: a recovery
      // prompt would go unseen or land on the wrong repo, so say what blocked
      // the merge instead, naming the repo when it is no longer on screen.
      toast(
        `Didn't update from ${ref} — uncommitted changes are in the way. Commit or stash them, then update again.`,
        { description: originNote },
      );
    } else if (outcome.kind === "dirty-blocked") {
      // The merge was refused, not attempted-and-broken: recover from the
      // already-resolved ref, so confirming costs no second fetch.
      recovery.begin({
        operationLabel: "update",
        detail: ref,
        reappliedMessage: `Updated from ${ref} and reapplied your changes.`,
        plainMessage: `Merged ${ref} into your branch.`,
        run: { op: "merge", ref: outcome.ref },
      });
    } else {
      toast.success(`Merged ${ref} into your branch.`);
    }
  }

  // The remedy when the upstream already carries this branch's commits under
  // other ids and nothing local is unique: move the branch (and the working tree)
  // onto the upstream tip the status was measured against, so the two match again
  // with every commit intact.
  async function doResetToUpstream() {
    const branch = head?.name;
    const upstream = head?.upstream;
    const tip = rewriteData?.upstreamTip;
    const localTip = rewriteData?.localTip;
    if (!branch || !upstream || !tip || !localTip) return;
    // The count is `ahead` rather than the status's patchEqual, which tallies
    // both sides of every matched pair; localOnly === 0 is what shows all of them
    // landed upstream.
    const alreadyThere =
      aheadCount === 1
        ? `The only commit on ${branch} is already on ${upstream} under a different id`
        : `All ${aheadCount} commits on ${branch} are already on ${upstream} under different ids`;
    const resetIn = repoPath;
    const ok = await useConfirm.getState().ask({
      title: `Reset ${branch} to ${upstream}?`,
      body: `${alreadyThere}. Resetting moves ${branch} to ${upstream}'s tip and rewrites your files to match, so no unique work is lost. Uncommitted changes block the reset — commit or stash them first.`,
      confirmLabel: `Reset to ${upstream}`,
      confirmVariant: "destructive",
    });
    if (!ok) return;
    // `hardReset` follows the live repo, where a same-named branch would pass
    // the HEAD check below; a switch under the prompt refuses instead.
    if (refuseIfSwitched(resetIn, "nothing was reset")) return;
    // HEAD can move while the dialog sits open; the captured branch is the only
    // one the confirmation described. Says so rather than returning quietly: the
    // user just confirmed a destructive action, and silence reads as "it worked".
    // Wording kept in step with the branch menu's twin and with HistoryDialogs'
    // Reset to commit pre-check.
    if (headNameRef.current !== branch) {
      toast.info("HEAD moved while the dialog was open — nothing was reset.");
      return;
    }
    if (
      refuseWhileBranchPushes(
        queryClient,
        repoPath,
        branch,
        headNameRef.current ?? null,
      )
    )
      return;
    // An outside fetch can move the upstream while the prompt sits open, so the
    // reset re-measures before it acts. A read that joins one in flight may have
    // begun before that fetch's ref write and return the older tip; the reset
    // then lands on the tip the probe proved carries every local commit.
    let fresh: BranchRewriteStatus;
    try {
      fresh = await queryClient.fetchQuery({
        ...branchRewriteStatusOptions(repoPath, branch),
        staleTime: 0,
      });
    } catch (e) {
      toastErrorWithNote(e, "Nothing was reset.");
      return;
    }
    if (refuseIfSwitched(resetIn, "nothing was reset")) return;
    // A push can start during the re-read; the reset moves the tip it sends.
    if (
      refuseWhileBranchPushes(
        queryClient,
        repoPath,
        branch,
        headNameRef.current ?? null,
      )
    )
      return;
    // No measurable upstream tip proves nothing moved.
    if (fresh.upstreamTip === null) {
      toast.info(UNCONFIRMED_NOTICE(upstream, branch));
      return;
    }
    if (fresh.upstreamTip !== tip) {
      toast.info(UPSTREAM_MOVED_NOTICE(upstream));
      return;
    }
    // Same upstream tip, but the read no longer proves the upstream carries
    // every commit: name a local move only when the read measured one, since an
    // unknown verdict (a failed reflog walk) proves nothing moved. A local move
    // that is still carried proceeds, and the backend's pin refuses it.
    if (!carriesAllLocalCommits(fresh)) {
      if (fresh.localTip !== null && fresh.localTip !== localTip) {
        toast.info(LOCAL_MOVED_NOTICE(branch));
      } else {
        toast.info(UNCONFIRMED_NOTICE(upstream, branch));
      }
      return;
    }
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return;
    }
    try {
      await hardReset.mutateAsync({
        hash: tip,
        expectedHead: localTip,
        expectedBranch: branch,
        expectedUpstream: tip,
      });
      toast.success(`Reset ${branch} to ${upstream}`);
    } catch (e) {
      onError(e);
    }
  }

  // `branch` names the pushed branch outright instead of HEAD, for a push
  // decided before an await that HEAD may have moved across. A named push
  // leaves `-u` to the backend, which reads THAT branch's tracking (untracked
  // or gone publishes with `-u`, tracked never retracks): `hasUpstream`
  // describes HEAD, which may no longer be that branch. Resolves true only when
  // the push mutation resolved; every refusal and failure resolves false.
  async function doPush(
    force: boolean,
    branch?: string,
    outcome?: PushOutcome,
    opts?: DoPushOpts,
  ): Promise<boolean> {
    // The force confirm and the fork-PR guard can both sit open across a
    // disconnect, and each lands here. Some routes also arrive after an await (a
    // status read, a fork-PR detection) another surface's push can start in.
    if (
      refuseWhileOffline() ||
      refuseWhilePushing() ||
      refuseWhilePublishing(queryClient, repoPath)
    )
      return false;
    if (refuseWhileSiblingPush(branch)) return false;
    let guard: PushGuard | undefined;
    // The push starts here, outside the try: the compiler refuses its
    // variables' value blocks inside one, and the push scans read them inline.
    const pushed = (async () => {
      guard = await push.mutateAsync({
        setUpstream: branch === undefined && !hasUpstream,
        force,
        branch,
        remote: opts?.remote,
        source: "header",
        // A HEAD push names no branch, so it records the one it starts on, which
        // keeps that branch held after a checkout; the current one is held too.
        startedOn: branch === undefined ? headNameRef.current : undefined,
        // ...and pins it, so a HEAD that moved before git resolves it refuses.
        expectedBranch: branch === undefined ? headPin : undefined,
        expectedHead: force ? opts?.expectedHead : undefined,
        creates: outcome === "created",
      });
    })();
    try {
      await pushed;
    } catch (e) {
      onError(e);
      closeForceConfirm();
    }
    if (guard === undefined) return false;
    const { away } = landedIn(repoPath);
    // The outcome toast claims only the pre-push decision (the push IPC
    // reports no create signal); the force toast's two degraded guard values
    // are the only post-push facts reported.
    if (force)
      toast.success(`Force pushed${away}`, {
        description: FORCE_PUSH_DEGRADED[guard],
      });
    else if (outcome !== undefined && branch !== undefined) {
      const copy = pushSuccessCopy({
        outcome,
        branch,
        remote: opts?.remote ?? "origin",
        tracks: true,
        away,
      });
      if (copy) toast.success(copy.title, { description: copy.description });
    }
    closeForceConfirm();
    return true;
  }

  // HEAD can move while the confirm sits open; the branch and tip it opened on
  // are the only ones its divergence verdict described. A move the status poll
  // has seen refuses at once; one it hasn't is caught by a direct status read
  // before the push. The push stays on the HEAD path (git's own push routing)
  // and carries both as pins, which the backend re-checks before every spawn.
  async function confirmForcePush() {
    // A click during the closing dialog's exit transition: nothing to confirm.
    if (!forceConfirm?.open) return;
    if (headNameRef.current !== forceConfirm.branch) {
      toast.info("HEAD moved while the dialog was open — nothing was pushed.");
      closeForceConfirm();
      return;
    }
    if (forceChecking.current) return;
    // Every pre-await read the continuation needs, pinned here: the repo, the
    // branch, and the confirm object itself (its identity is the open session).
    const confirmRepo = repoPath;
    const confirm = forceConfirm;
    const branch = confirm.branch;
    // The tip the confirm opened on, which its evidence described.
    const tip = confirm.tip;
    if (tip === null) {
      toast.info("Couldn't confirm the current branch — nothing was pushed.");
      closeForceConfirm();
      return;
    }
    if ((head?.oid ?? null) !== tip) {
      toast.info(
        `${branch ?? "HEAD"} changed while the dialog was open — nothing was pushed.`,
      );
      closeForceConfirm();
      return;
    }
    forceChecking.current = true;
    setForceReading(true);
    let readName: string | null | undefined;
    let readTip: string | null = null;
    await (async () => {
      try {
        // The factory's queryFn straight, never fetchQuery: that joins an
        // in-flight poll, which may have been spawned before the click.
        const read = (await repoStatusOptions(confirmRepo).queryFn()).branch;
        readName = read.name;
        readTip = read.oid;
      } catch {
        toast.info("Couldn't confirm the current branch — nothing was pushed.");
        if (forceConfirmRef.current === confirm) closeForceConfirm();
      }
    })().finally(() => {
      forceChecking.current = false;
      setForceReading(false);
    });
    if (readName === undefined) return;
    // `push` follows the live repo, so a switch during the read refuses.
    if (refuseIfSwitched(confirmRepo, "nothing was pushed")) return;
    // Cancelled or reopened during the read: that click no longer stands.
    if (forceConfirmRef.current !== confirm) return;
    if (readName !== branch) {
      toast.info("HEAD moved while the dialog was open — nothing was pushed.");
      closeForceConfirm();
      return;
    }
    if (readTip !== tip) {
      toast.info(
        `${branch ?? "HEAD"} changed while the dialog was open — nothing was pushed.`,
      );
      closeForceConfirm();
      return;
    }
    void doPush(true, undefined, undefined, { expectedHead: tip });
  }

  function openForceConfirm() {
    setForceConfirm({
      branch: head?.name ?? null,
      upstream: head?.upstream ?? null,
      tip: head?.oid ?? null,
      open: true,
    });
  }
  const forceUpstream = forceConfirm?.upstream;
  // The live verdicts describe HEAD, so they show only while HEAD is still the
  // dialog's branch (a moved HEAD is refused by the confirm on the same test),
  // and never in the exit frames, which may already belong to another repo.
  const forceEvidence =
    forceConfirm?.open === true && head?.name === forceConfirm.branch;
  const forceActPending = headerPushPending || forceReading;
  const forceKeptBranch = forceConfirmKeptBranch(
    forceConfirm?.branch ?? null,
    keptHead,
  );
  // A HEAD that moved onto an agent session's branch under the open confirm
  // holds it too. Ranked after Keep local, which holds only while HEAD is still
  // the confirm's branch: a session HEAD never opens the confirm, so the two
  // can't both hold.
  const forceSessionBranch =
    head?.name && isSessionBranchName(head.name) ? head.name : null;

  // Publishing an untracked branch that is really a local copy of a fork PR's
  // head pushes a separate copy to its destination and leaves the PR untouched — check
  // for that before publishing, and let the guard offer the fork instead. Purely
  // advisory: a detection failure is indistinguishable from no match and falls
  // through to the publish confirm. Pushes to a tracked upstream (and force
  // pushes, which need one) are correct as they stand and never ask.
  async function beginPush(force: boolean) {
    if (refuseWhileOffline()) return;
    // A repeat press before the held Push renders: the press in flight owns it.
    if ((detectionsRef.current[repoPath] ?? 0) > 0) return;
    // A press from an earlier mount of the bar, which this instance never counted.
    if (headerDetectionFor(repoPath) !== null) return;
    const branch = head?.name;
    const facts = {
      upstream: head?.upstream ?? null,
      upstreamGone: head?.upstreamGone === true,
    };
    if (force || !branch || !willPublish(facts)) {
      // A bare push lands where git's push config sends it, which can be a
      // branch the remote doesn't have yet. The everyday push goes to its own
      // upstream, which exists, so it pays no read at all.
      const pushRemote = head?.pushRemote ?? null;
      const pushBranch = head?.pushBranch ?? null;
      const toUpstream =
        pushRemote === (head?.upstreamRemote ?? null) &&
        pushBranch === (head?.upstreamBranch ?? null);
      if (
        force ||
        !branch ||
        toUpstream ||
        pushRemote === null ||
        pushBranch === null
      ) {
        void doPush(force);
        return;
      }
      void beginBarePush(branch, pushRemote, pushBranch);
      return;
    }
    const pushedIn = repoPath;
    // The fork-PR check runs alongside the local reads, in two phases: before
    // the ask its settle only records, and the decision reads that record after
    // the last await; once the prompt is up, a settle swaps it for the guard or
    // releases its hold. A holder object, so the record keeps its type across
    // the awaits.
    let asked: ConfirmRequest | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = { settled: false, found: null as ForkPrMatch | null };
    // Push holds from the press until the prompt (the modal is the exclusion
    // from then on), the guard, a return, or the check's settle, whichever is
    // first; once per press, so the per-repo count can't drop twice.
    let marked = true;
    shiftDetections(pushedIn, 1);
    // The module-store twin of the mark: the branch switcher paints and holds
    // the branch's row from it, and its token-checked release still lands after
    // an unmount or a newer press.
    const detection = beginHeaderDetection(pushedIn, branch);
    const releaseMark = () => {
      if (!marked) return;
      marked = false;
      shiftDetections(pushedIn, -1);
      endHeaderDetection(detection);
    };
    // Every route from here pushes `branch` by name, so a HEAD that moved
    // during the round-trip changes nothing: the match still describes it.
    const openGuard = (match: ForkPrMatch) => {
      forkGuardSeq.current += 1;
      setForkGuard({
        token: forkGuardSeq.current,
        repo: pushedIn,
        match,
        branch,
        destination: route.destination,
        open: true,
      });
    };
    // A match lands only on this press's own prompt, still showing, in the repo
    // it was asked in; a later one is announced once the push lands.
    // The publish destination's push URL, once read: a match whose head
    // repository and branch ARE that destination is no separate copy, since
    // the publish updates that pull request, so it counts as no match.
    const route = { pushUrl: null as string | null, destination: "origin" };
    const updatesForkPr = (m: ForkPrMatch) =>
      publishUpdatesForkPr(m, route.pushUrl, branch, slugFromRemoteUrl);
    const onPromptSettle = (m: ForkPrMatch | null) => {
      clearTimeout(timer);
      if (m === null || updatesForkPr(m)) {
        useConfirm.getState().setRequestHold(asked, {});
        return;
      }
      if (
        asked !== null &&
        useConfirm.getState().request === asked &&
        landedIn(pushedIn).live
      ) {
        withdrawPublishConfirm(publishAsk);
        openGuard(m);
      }
    };
    const check = forgeDetectForkPrForBranch(pushedIn, branch)
      .catch(() => null)
      .then((m) => {
        probe.settled = true;
        probe.found = m;
        releaseMark();
        if (asked !== null) onPromptSettle(m);
        return m;
      });
    // Publish goes where the backend routes this branch: its row of a fresh
    // branch list, matched by NAME (a HEAD move during the read still publishes
    // the branch pressed). A branch the destination already has (as of the last
    // fetch) only fast-forwards and tracks, so only a create asks first; the
    // list mirrors the FETCH side, so a differing push URL asks too.
    const [list, rows] = await Promise.all([
      queryClient
        .fetchQuery(remoteBranchesOptions(pushedIn))
        .catch(() => undefined),
      gitBranches(pushedIn).catch(() => undefined),
    ]);
    // The prompt stamps whichever repo is live when it asks.
    if (
      refuseIfSwitched(
        pushedIn,
        "nothing was published",
        "before the push started",
      )
    ) {
      releaseMark();
      return;
    }
    const row = rows?.find((r) => r.name === branch);
    // The press's gate read the cached status; the fresh row decides, so an
    // upstream set out of app since that read never publishes over it.
    const rowFacts = row && {
      upstream: row.upstream,
      upstreamGone: row.upstreamGone,
    };
    if (row === undefined || !rowFacts || !willPublish(rowFacts)) {
      releaseMark();
      toast.info(
        `Couldn't confirm where ${branch} publishes — nothing was published.`,
      );
      return;
    }
    const target = rowPushTarget({
      ...row,
      upstreamBranch: upstreamBranchName(row.upstreamRemoteRef),
    });
    // A refused target gets no confirm and no guard: the push names no remote,
    // so the backend's typed refusal answers before any network.
    const destination = (() => {
      switch (target.kind) {
        case "to":
          return target.remote;
        case "unknown":
          return "origin";
        case "refused":
          return undefined;
      }
    })();
    let outcome: PushOutcome | undefined;
    if (destination === undefined) releaseMark();
    else {
      setHeaderDetectionRemote(detection, destination);
      route.destination = destination;
      const [fetchUrl, pushUrl] = await Promise.all([
        gitRemoteUrl(pushedIn, destination).catch(() => null),
        gitRemotePushUrl(pushedIn, destination).catch(() => null),
      ]);
      if (
        refuseIfSwitched(
          pushedIn,
          "nothing was published",
          "before the push started",
        )
      ) {
        releaseMark();
        return;
      }
      // A push that started during the reads refuses before any prompt.
      if (
        refuseWhilePushing() ||
        refuseWhilePublishing(queryClient, repoPath)
      ) {
        releaseMark();
        return;
      }
      if (refuseWhileSiblingPush(branch)) {
        releaseMark();
        return;
      }
      route.pushUrl = pushUrl;
      const presence = presenceUnderUrls(
        remoteHasBranch(list, destination, branch),
        fetchUrl,
        pushUrl,
      );
      const create = willCreateOnRemote({
        ...rowFacts,
        remoteHasSameName: presence,
      });
      outcome = pushOutcome({ willPublish: true, create, presence });
      if (create) {
        // The decision point: nothing awaits between here and the ask.
        releaseMark();
        if (probe.settled && probe.found) {
          // A repeat press can match while this bar's own publish prompt is
          // still up; the guard replaces it rather than stacking over it.
          if (!updatesForkPr(probe.found)) {
            withdrawPublishConfirm(publishAsk);
            openGuard(probe.found);
            return;
          }
        }
        const answer = askPublishConfirm(
          {
            branch,
            remote: destination,
            pushUrl,
            visibility: visibilityApplies(destination, fetchUrl, pushUrl)
              ? recordedVisibility(settings.data?.recentRepos, pushedIn)
              : null,
            goneUpstream: rowFacts.upstreamGone,
            upstreamRemote: row.upstreamRemote,
            upstreamBranch: upstreamBranchName(row.upstreamRemoteRef),
            heldReason: probe.settled ? undefined : PUBLISH_FORK_CHECK_REASON,
          },
          publishAsk,
        );
        asked = publishAsk.current;
        // Past the bound Publish frees with a note; the hold's identity pin
        // makes a fire on a gone prompt a no-op.
        if (!probe.settled) {
          timer = setTimeout(() => {
            if (!probe.settled)
              useConfirm
                .getState()
                .setRequestHold(asked, { note: PUBLISH_FORK_CHECK_NOTE });
          }, PUBLISH_FORK_CHECK_BOUND_MS);
          void answer.finally(() => clearTimeout(timer));
        }
        const ok = await answer;
        if (!ok) return;
      } else {
        // No prompt to hold, so the check decides before the push, and the
        // refusals re-run after it: it can take the backend's whole bound.
        const match = await check;
        releaseMark();
        // `push` follows the live repo, while the branch name, the fork match
        // and the decision to publish all belong to the old one: a switch
        // during the round-trip refuses rather than publish there.
        const { live, away } = landedIn(pushedIn);
        if (!live) {
          toast.info(
            `Didn't publish ${branch}${away} — you switched repositories before the push started.`,
          );
          return;
        }
        if (
          refuseWhilePushing() ||
          refuseWhilePublishing(queryClient, repoPath)
        )
          return;
        if (refuseWhileSiblingPush(branch)) return;
        if (match && !updatesForkPr(match)) {
          withdrawPublishConfirm(publishAsk);
          openGuard(match);
          return;
        }
      }
    }
    // Pushes `branch` by name: a HEAD that moved under the prompt publishes the
    // branch it named. doPush re-checks offline and running pushes itself.
    const ran = doPush(false, branch, outcome, { remote: destination });
    // Only a match the guard would have offered counts as late; a refused
    // route names no destination to announce.
    noticeLateForkMatch({
      ran,
      check: check.then((m) =>
        m === null || updatesForkPr(m) || destination === undefined ? null : m,
      ),
      repo: pushedIn,
      branch,
      remote: destination ?? "origin",
    });
  }

  // A tracked branch whose bare push git sends somewhere other than its upstream
  // (push.default=current on a differently named upstream, a pushRemote or
  // remote.pushDefault): asks first when that destination doesn't exist yet. A
  // confirmed push names branch, remote and destination outright, so a HEAD move
  // or a config edit under the prompt can't change what the prompt described.
  async function beginBarePush(
    branch: string,
    pushRemote: string,
    pushBranch: string,
  ) {
    const pushedIn = repoPath;
    const switchedAway = () =>
      refuseIfSwitched(
        pushedIn,
        "nothing was pushed",
        "before the push started",
      );
    const [list, fetchUrl, pushUrl] = await Promise.all([
      queryClient
        .fetchQuery(remoteBranchesOptions(pushedIn))
        .catch(() => undefined),
      gitRemoteUrl(pushedIn, pushRemote).catch(() => null),
      gitRemotePushUrl(pushedIn, pushRemote).catch(() => null),
    ]);
    if (switchedAway()) return;
    const presence = presenceUnderUrls(
      remoteHasBranch(list, pushRemote, pushBranch),
      fetchUrl,
      pushUrl,
    );
    const create = pushWouldCreate({ pushRemote, pushBranch, presence });
    if (create !== true) {
      // doPush pushes HEAD, and the destination was read for `branch`.
      if (headNameRef.current !== branch) {
        toast.info("HEAD moved — nothing was pushed.");
        return;
      }
      void doPush(false);
      return;
    }
    // A push that started during the reads refuses before any prompt.
    if (refuseWhilePushing() || refuseWhilePublishing(queryClient, repoPath))
      return;
    if (refuseWhileSiblingPush(branch)) return;
    const ok = await askPublishConfirm(
      {
        branch,
        remote: pushRemote,
        pushUrl,
        visibility: visibilityApplies(pushRemote, fetchUrl, pushUrl)
          ? recordedVisibility(settings.data?.recentRepos, pushedIn)
          : null,
        goneUpstream: false,
        upstreamRemote: null,
        upstreamBranch: null,
        ...(pushBranch === branch ? {} : { createdBranch: pushBranch }),
      },
      publishAsk,
    );
    if (!ok) return;
    if (switchedAway()) return;
    if (
      refuseWhileOffline() ||
      refuseWhilePushing() ||
      refuseWhilePublishing(queryClient, repoPath)
    )
      return;
    if (refuseWhileSiblingPush(branch)) return;
    const destination =
      pushBranch === branch ? {} : { remoteBranch: pushBranch };
    const outcome = pushOutcome({ willPublish: true, create, presence });
    try {
      // Sets no upstream, exactly like the bare push it stands in for.
      await push.mutateAsync({
        setUpstream: false,
        branch,
        remote: pushRemote,
        remoteBranch: pushBranch,
        source: "header",
        // Leases on a create only when the list read the destination absent: an
        // unknown presence (push URL elsewhere) may be an unfetched ancestor.
        creates: outcome === "created",
      });
      const copy = pushSuccessCopy({
        outcome,
        branch,
        remote: pushRemote,
        ...destination,
        tracks: false,
        away: landedIn(pushedIn).away,
      });
      if (copy) toast.success(copy.title, { description: copy.description });
    } catch (e) {
      onError(e);
    }
  }

  function openPushMenu() {
    const menu = sync.mismatchMenu;
    if (!menu) return;
    setPushMenuCapture({ repo: repoPath, menu });
    setPushMenuOpen(true);
  }

  // Each item pushes the destination the menu showed when it opened, by name and
  // pinned to the branch it opened on: never the HEAD arm, whose bare push git
  // refuses here. "Publish" retracks to the SAME remote; the tracked push never
  // does.
  async function pushFromMenu(target: "tracked" | "publish") {
    const capture = pushMenuCapture;
    if (!capture) return;
    if (refuseWhileOffline()) return;
    if (
      refuseIfSwitched(
        capture.repo,
        "nothing was pushed",
        "while the menu was open",
      )
    )
      return;
    if (refuseWhilePushing() || refuseWhilePublishing(queryClient, repoPath))
      return;
    const { branch, remote, remoteBranch } = capture.menu;
    if (headNameRef.current !== branch) {
      toast.info("HEAD moved — nothing was pushed.");
      return;
    }
    if (refuseWhileSiblingPush(branch)) return;
    // Runs outside the try that catches it: the compiler refuses its value
    // blocks inside one, and the push scans read its writes where they are.
    const pushing = (async () => {
      if (target === "tracked") {
        await push.mutateAsync({
          setUpstream: false,
          branch,
          remote,
          remoteBranch,
          expectedBranch: branch,
          source: "header",
        });
        toast.success(
          `Pushed ${branch} to ${remote}/${remoteBranch}${landedIn(capture.repo).away}`,
        );
      } else {
        // A same-named branch the remote already has (as of the last fetch) is
        // only fast-forwarded and tracked; an unloaded list asks, and so does a
        // remote whose push URL differs from the fetch side the list mirrors.
        const listed = remoteHasBranch(remoteBranches.data, remote, branch);
        const [fetchUrl, pushUrl] = await Promise.all([
          gitRemoteUrl(capture.repo, remote).catch(() => null),
          gitRemotePushUrl(capture.repo, remote).catch(() => null),
        ]);
        const switchedAway = () =>
          refuseIfSwitched(
            capture.repo,
            "nothing was pushed",
            "before the push started",
          );
        if (switchedAway()) return;
        const presence = presenceUnderUrls(listed, fetchUrl, pushUrl);
        const create = willCreateOnRemote({
          upstream: head?.upstream ?? null,
          upstreamGone: head?.upstreamGone === true,
          setUpstream: true,
          remoteHasSameName: presence,
        });
        const outcome = pushOutcome({ willPublish: true, create, presence });
        if (create) {
          // The prompt stamps whichever repo is live when it asks, and Base UI
          // returns focus to the menu's trigger once its close finishes.
          await pushMenuClose.waitClosed();
          if (switchedAway()) return;
          const ok = await askPublishConfirm(
            {
              branch,
              remote,
              pushUrl,
              visibility: visibilityApplies(remote, fetchUrl, pushUrl)
                ? recordedVisibility(settings.data?.recentRepos, capture.repo)
                : null,
              goneUpstream: false,
              upstreamRemote: null,
              upstreamBranch: null,
            },
            publishAsk,
          );
          if (!ok) return;
        }
        // This route pushes directly, so the window its reads (and any prompt)
        // opened re-runs the checks doPush would: a push started meanwhile, or
        // a HEAD move.
        if (
          refuseWhileOffline() ||
          refuseWhilePushing() ||
          refuseWhilePublishing(queryClient, repoPath)
        )
          return;
        if (headNameRef.current !== branch) {
          toast.info("HEAD moved — nothing was pushed.");
          return;
        }
        if (refuseWhileSiblingPush(branch)) return;
        await push.mutateAsync({
          setUpstream: true,
          branch,
          remote,
          source: "header",
          expectedBranch: branch,
          creates: outcome === "created",
        });
        const { away } = landedIn(capture.repo);
        // A create keeps the retrack tail; the other outcomes' description
        // carries it.
        const copy =
          outcome === "created"
            ? {
                title: `Published ${branch} to ${remote}${away} — Push now sends to ${remote}/${branch}`,
              }
            : pushSuccessCopy({ outcome, branch, remote, tracks: true, away });
        if (copy) toast.success(copy.title, { description: copy.description });
      }
    })();
    try {
      await pushing;
    } catch (e) {
      onError(e);
    }
  }

  // One dispatch for the button and the hotkey. A mismatch outranks divergence:
  // force through a cross-name refspec would bypass the push routing the force
  // confirm relies on.
  function pressPush() {
    if (sync.mismatchMenu) openPushMenu();
    else if (diverged) openForceConfirm();
    else void beginPush(false);
  }

  // An open menu row, live while the status still names the pinned destinations
  // (so its hold reason matches its state); held with its pinned label once HEAD
  // or the upstream moved under it. A click always pushes the pinned names.
  const pinnedMenu = pushMenuCapture?.menu;
  const liveMenu = sync.mismatchMenu;
  const sameTarget =
    liveMenu !== null &&
    pinnedMenu !== undefined &&
    liveMenu.branch === pinnedMenu.branch &&
    liveMenu.remote === pinnedMenu.remote &&
    liveMenu.remoteBranch === pinnedMenu.remoteBranch;
  const menuRow = (
    pinned: MismatchMenuItem,
    live: MismatchMenuItem | null | undefined,
  ): MismatchMenuItem => {
    if (!sameTarget || !live) return { label: pinned.label, disabled: true };
    if (live.disabled) return live;
    // The menu can be open when another surface's push starts.
    if (otherPushRunning)
      return {
        label: `${live.label} (${branchPushHoldItemReason(otherPushPaused)})`,
        disabled: true,
      };
    return {
      label: `${live.label}${offlineSuffix}`,
      disabled: !!offlineHold,
    };
  };
  const trackedRow =
    pinnedMenu?.pushToTracked &&
    menuRow(pinnedMenu.pushToTracked, liveMenu?.pushToTracked);
  const publishRow =
    pinnedMenu && menuRow(pinnedMenu.publish, liveMenu?.publish);

  // A network op started now would queue behind a running push on the repo's
  // network lock for up to a minute, so it refuses and says why instead.
  function refuseWhilePushing(): boolean {
    return refuseWhilePushRuns(queryClient, repoPath);
  }

  // A push of a branch another worktree of this repository is already sending
  // would race it. Own pushes refuse first through refuseWhilePushing, so this
  // adds only the sibling arm; `branch` absent = HEAD.
  function refuseWhileSiblingPush(branch?: string): boolean {
    const sending = branch ?? headNameRef.current;
    if (!sending) return false;
    return refuseWhileBranchPushes(
      queryClient,
      repoPath,
      sending,
      headNameRef.current ?? null,
    );
  }

  // Hotkeys mirror the buttons' own holds (sync-controls-state.ts); the routes
  // they start refuse while another surface's push runs. The held Publish arm
  // renders none of these four buttons, so every one of their hotkeys holds too.
  useHotkeyAction(
    "fetch",
    () => void doFetch(false),
    hotkeys.fetch && !publishPending,
  );
  useHotkeyAction(
    "pull",
    () => void doPull("ffOnly"),
    hotkeys.pull && !publishPending,
  );
  useHotkeyAction(
    "push",
    () => {
      if (sync.pushSessionReason) {
        toast.info(sync.pushSessionReason);
        return;
      }
      if (sync.pushKeptLocalReason) {
        toast.info(sync.pushKeptLocalReason);
        return;
      }
      if (!refuseWhilePushing()) pressPush();
    },
    hotkeys.push && !publishPending && !detecting,
  );
  // Palette-only (defaultBinding: null) and gated on the fork's `upstream`
  // remote existing (and not detached), so it hides itself when there's nothing
  // to sync from or nowhere to merge into.
  useHotkeyAction(
    "update-from-upstream",
    () => void doUpdateFromUpstream(),
    hotkeys.updateFromUpstream && !publishPending,
  );

  if (publishArm) {
    return (
      // A silent landing spot for focus across the swap with the sync cluster.
      <div ref={controlsRef} tabIndex={-1} className="flex outline-none">
        <PublishRepoControl
          repoPath={repoPath}
          providers={publish.providers}
          reserveCaret
          // Folds to its icon on the header's container, not the viewport.
          foldClassName="@max-3xl/repo-header:hidden"
          // A settled answer is already known, so it wins even offline; before
          // that, offline says the check waits for the connection.
          disabledTitle={
            publish.settled
              ? "Sign in with the GitHub CLI (gh auth login), GitLab CLI (glab auth login), or connect a Bitbucket account to publish"
              : publishPendingReason(offlineHold)
          }
        />
      </div>
    );
  }

  return (
    <div
      ref={controlsRef}
      tabIndex={-1}
      className="flex items-center gap-2 outline-none"
    >
      {/* Every segment rides DisabledReasonButton's wrapper span. Those spans
          have no `data-slot`, so they opt out of ButtonGroup's
          border-collapse/rounding child selectors
          (`*:data-slot:rounded-r-none` + `[&>[data-slot]~[data-slot]]`) —
          ButtonGroup then contributes only layout + `role="group"`, and THIS
          call site owns the seams explicitly on the Buttons. The vendored Button
          is square (`rounded-none` in its cva root and `sm` variant), so the only
          load-bearing seam class is `border-l-0` on the joins. Keep it that way: a
          future reorder must set these classes, not lean on ButtonGroup's
          adjacency magic (it has now misfired on two arrangements). The group's
          `*:focus-visible:z-10` also can't reach the Buttons through the spans,
          so each Button carries `focus-visible:relative focus-visible:z-10`. */}
      <ButtonGroup aria-label="Sync actions">
        <DisabledReasonButton
          variant="outline"
          size="sm"
          // Every hold carries a reason, so none of the flips between them
          // drops focus by turning the button natively disabled. A running sync
          // outranks offline: it is real, and fails live if the connection drops.
          disabled={sync.fetch.disabled}
          reason={sync.fetch.reason}
          title={fetchHintTitle}
          aria-label="Fetch"
          aria-keyshortcuts={fetchKeyshortcuts}
          // The right padding folds with the label, at the header container's
          // 50rem: the leading-icon rule already pulls the left side to pl-1.5,
          // so at the sm size's px-2.5 the lone icon would sit off-center.
          className="focus-visible:relative focus-visible:z-10 @max-[50rem]/repo-header:pr-1.5"
          onClick={() => void doFetch(false)}
        >
          {/* Every spinner here takes the sm icon box (size-3.5): the Spinner's
              own size-4 would shift the cluster 2px each time a sync starts. */}
          {fetchRemote.isPending || autoFetch.isPending ? (
            <Spinner data-icon="inline-start" className="size-3.5" />
          ) : (
            <ArrowsClockwiseIcon data-icon="inline-start" />
          )}
          {/* Labels show from 50rem of the header's container, where the widest
              header still fits with them; every icon, count, and accessible
              name stays put at every width. */}
          <span className="hidden @min-[50rem]/repo-header:inline">Fetch</span>
        </DisabledReasonButton>
        <DisabledReasonButton
          variant="outline"
          size="sm"
          // A description-only reason repeats the `aria-label` (read twice by
          // AT, the price of the mechanism). The wrapper hovers the reason, else
          // `pullTitle`.
          disabled={sync.pull.disabled}
          reason={sync.pull.reason}
          title={pullTitle}
          aria-label={sync.pullName}
          aria-keyshortcuts={pullKeyshortcuts}
          className="border-l-0 focus-visible:relative focus-visible:z-10 @max-[50rem]/repo-header:pr-1.5"
          onClick={() => void doPull("ffOnly")}
        >
          {/* Covers the recovery compounds too: with the preference on they
              run with no dialog open to show progress. */}
          {pull.isPending || recovery.pending ? (
            <Spinner data-icon="inline-start" className="size-3.5" />
          ) : (
            <ArrowDownIcon data-icon="inline-start" />
          )}
          <span className="hidden @min-[50rem]/repo-header:inline">Pull</span>
          {behindCount > 0 && (
            <span
              aria-hidden="true"
              className="text-muted-foreground tabular-nums"
            >
              {behindCount}
            </span>
          )}
        </DisabledReasonButton>
        <DropdownMenu
          open={pullMenuOpen}
          onOpenChange={(o) => setPullMenuOpen(o)}
          onOpenChangeComplete={pullMenuClose.onOpenChangeComplete}
        >
          <DropdownMenuTrigger
            render={
              <DisabledReasonButton
                variant="outline"
                size="sm"
                aria-label="Pull options"
                // Reachable whenever there's a menu item to show: the pull
                // reconcile options (need a tracking upstream) or "Update from
                // upstream" (needs the fork's upstream remote).
                disabled={sync.pullOptions.disabled}
                reason={sync.pullOptions.reason}
                className="border-l-0 px-1.5 focus-visible:relative focus-visible:z-10"
              >
                <CaretDownIcon />
              </DisabledReasonButton>
            }
          />
          <DropdownMenuContent align="end" className="min-w-48">
            {hasUpstream && (
              <>
                <DropdownMenuItem
                  className={MENU_HELD_ROW_CLASS}
                  disabled={!!offlineHold}
                  onClick={() => void doPull("rebase")}
                >
                  Pull with rebase{offlineSuffix}
                </DropdownMenuItem>
                {/* Disabled with the reason IN the label: a disabled menu item
                    surfaces no tooltip, and the branch menu states the same
                    refusal the same way. */}
                <DropdownMenuItem
                  className={MENU_HELD_ROW_CLASS}
                  disabled={mergeRow.disabled}
                  title={mergeRow.title}
                  onClick={() => void doPull("merge")}
                >
                  {mergeRow.label}
                </DropdownMenuItem>
                {/* Offered only once the probe has measured an upstream that
                    carries every one of these commits, with no unique local
                    work; every other divergence keeps the two pull items
                    alone. While the probe re-reads over an answer that offered
                    it, the row holds its place with no onClick at all. */}
                {rewriteChecking && carriesAllLocalCommits(rewrite.data) ? (
                  <DropdownMenuItem className={MENU_HELD_ROW_CLASS} disabled>
                    Reset to {head?.upstream}… (checking the remote…)
                  </DropdownMenuItem>
                ) : (
                  remoteRebased && (
                    <DropdownMenuItem
                      className={MENU_HELD_ROW_CLASS}
                      onClick={() => void doResetToUpstream()}
                    >
                      Reset to {head?.upstream}…
                    </DropdownMenuItem>
                  )
                )}
              </>
            )}
            {canUpdateUpstream && (
              <>
                {hasUpstream && <DropdownMenuSeparator />}
                {/* Base UI menu items fire on onClick, NOT onSelect. */}
                <DropdownMenuItem
                  className={MENU_HELD_ROW_CLASS}
                  disabled={!!offlineHold}
                  onClick={() => void doUpdateFromUpstream()}
                >
                  Update from upstream{offlineSuffix}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {sync.mismatchMenu ? (
          // git would refuse a bare push here, so Push is a menu of named
          // destinations. The trigger never pushes, and shows no diverged warning:
          // there is no force arm in this state.
          <DropdownMenu
            open={pushMenuOpen}
            onOpenChange={(o) => {
              if (o) openPushMenu();
              else setPushMenuOpen(false);
            }}
            onOpenChangeComplete={pushMenuClose.onOpenChangeComplete}
          >
            <DropdownMenuTrigger
              render={
                <DisabledReasonButton
                  ref={pushControlRef}
                  variant="outline"
                  size="sm"
                  disabled={pushHold.disabled}
                  reason={pushHold.reason}
                  title={pushTitle}
                  aria-label={sync.pushName}
                  aria-keyshortcuts={pushKeyshortcuts}
                  className="border-l-0 focus-visible:relative focus-visible:z-10 @max-[50rem]/repo-header:pr-1.5"
                >
                  {headerPushPending || detecting ? (
                    <Spinner data-icon="inline-start" className="size-3.5" />
                  ) : (
                    <ArrowUpIcon data-icon="inline-start" />
                  )}
                  <span className="hidden @min-[50rem]/repo-header:inline">
                    {pushLabel}
                  </span>
                  {aheadCount > 0 && (
                    <span
                      aria-hidden="true"
                      className="text-muted-foreground tabular-nums"
                    >
                      {aheadCount}
                    </span>
                  )}
                  <CaretDownIcon data-icon="inline-end" />
                </DisabledReasonButton>
              }
            />
            <DropdownMenuContent align="end" className="min-w-48">
              {pinnedMenu && (
                // The label names the group for assistive tech; Base UI's
                // GroupLabel must sit inside a group.
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{pinnedMenu.groupLabel}</DropdownMenuLabel>
                  {trackedRow && (
                    <DropdownMenuItem
                      className={MENU_HELD_ROW_CLASS}
                      disabled={trackedRow.disabled}
                      onClick={() => void pushFromMenu("tracked")}
                    >
                      {trackedRow.label}
                    </DropdownMenuItem>
                  )}
                  {publishRow && (
                    <DropdownMenuItem
                      className={MENU_HELD_ROW_CLASS}
                      disabled={publishRow.disabled}
                      onClick={() => void pushFromMenu("publish")}
                    >
                      {publishRow.label}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <DisabledReasonButton
            ref={pushControlRef}
            variant="outline"
            size="sm"
            disabled={pushHold.disabled}
            reason={pushHold.reason}
            title={pushTitle}
            aria-label={sync.pushName}
            aria-keyshortcuts={pushKeyshortcuts}
            className="border-l-0 focus-visible:relative focus-visible:z-10 @max-[50rem]/repo-header:pr-1.5"
            onClick={pressPush}
          >
            {headerPushPending || detecting ? (
              <Spinner data-icon="inline-start" className="size-3.5" />
            ) : diverged ? (
              <WarningIcon data-icon="inline-start" />
            ) : (
              <ArrowUpIcon data-icon="inline-start" />
            )}
            <span className="hidden @min-[50rem]/repo-header:inline">
              {pushLabel}
            </span>
            {aheadCount > 0 && (
              <span
                aria-hidden="true"
                className="text-muted-foreground tabular-nums"
              >
                {aheadCount}
              </span>
            )}
          </DisabledReasonButton>
        )}
      </ButtonGroup>

      <Dialog
        open={forceConfirm?.open ?? false}
        onOpenChange={(o) => {
          if (!o) closeForceConfirm();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Force push?</DialogTitle>
            <DialogDescription>
              Your branch and {forceUpstream} have diverged (usually after
              amending or resetting a pushed commit). Force pushing rewrites the
              remote branch to match your local one. Uses --force-with-lease
              and, where your Git can check it, --force-if-includes — the pair
              aborts rather than overwrite work your branch doesn't include,
              even work a background fetch has already seen.
            </DialogDescription>
          </DialogHeader>
          {/* The measured arms — both state what the counts SHOW, never how the
              upstream came to look that way (a rebase, a force push and a
              cherry-pick all leave patch twins). `localAtRisk` counts the work
              only this branch has, for which a rebasing pull (not a force push)
              is the remedy — equally true under ordinary divergence. Both are
              live, so a probe landing after the dialog opens still shows, and
              both hide while the status shows another HEAD. */}
          {forceEvidence && remoteRebased && (
            <p className="text-muted-foreground text-sm">
              {forceUpstream} already carries every commit on your branch under
              different ids. Force pushing would replace them with your copies;
              "Reset to {forceUpstream}" in the Pull menu keeps the same work
              and matches the remote instead.
            </p>
          )}
          {forceEvidence && localAtRisk > 0 && (
            <p className="text-muted-foreground text-sm">
              {localAtRisk} commit{localAtRisk === 1 ? "" : "s"} exist
              {localAtRisk === 1 ? "s" : ""} only on your branch
              {/* Only asserted where the counts actually found commits on the
                  other side — an amended tip plus one new local commit leaves
                  `remoteOnly` at zero, and the clause would be false. */}
              {remoteAhead > 0
                ? `, and ${forceUpstream} has ${remoteAhead} commit${remoteAhead === 1 ? "" : "s"} yours doesn't`
                : ""}
              . Pull with rebase keeps yours and replays them on top of{" "}
              {forceUpstream}.
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={closeForceConfirm}>
              Cancel
            </Button>
            <DisabledReasonButton
              variant="destructive"
              disabled={
                forceKeptBranch !== null ||
                forceSessionBranch !== null ||
                forceActPending ||
                otherPushRunning ||
                !!offlineHold
              }
              reason={(() => {
                switch (true) {
                  case forceKeptBranch !== null:
                    return keptLocalReason(forceKeptBranch, "push");
                  case forceSessionBranch !== null:
                    return sessionBranchPushReason(forceSessionBranch);
                  case forceActPending:
                    return ACT_PENDING_REASON;
                  case otherPushRunning:
                    return otherPushReason;
                  default:
                    return offlineHold;
                }
              })()}
              onClick={() => void confirmForcePush()}
            >
              {forceActPending && <Spinner data-icon="inline-start" />}
              Force push
            </DisabledReasonButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {forkGuard && (
        <ForkPrPublishGuard
          key={forkGuard.token}
          repoPath={forkGuard.repo}
          match={forkGuard.open ? forkGuard.match : null}
          branch={forkGuard.branch}
          destination={forkGuard.destination}
          onClose={() => closeForkGuard(forkGuard.token)}
          onPublishAnyway={() => {
            // Refused before the dialog closes, so it stays to retry from.
            if (
              forkGuard.open &&
              forkGuard.repo === repoPath &&
              (refuseWhilePushing() ||
                refuseWhilePublishing(queryClient, repoPath))
            )
              return;
            closeForkGuard(forkGuard.token);
            // Only this open, in its own still-live repo: `open` covers a
            // click during the dialog's close transition (silently), the
            // repo check a switch.
            if (
              !forkGuard.open ||
              refuseIfSwitched(forkGuard.repo, "nothing was published")
            )
              return;
            void doPush(
              false,
              forkGuard.branch,
              pushOutcome({
                willPublish: true,
                create: undefined,
                presence: undefined,
              }),
              { remote: forkGuard.destination },
            );
          }}
        />
      )}

      {recovery.dialog}
      {pullDropGuard.dialog}
    </div>
  );
}
