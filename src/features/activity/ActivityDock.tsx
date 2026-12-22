import {
  BellIcon,
  CaretDownIcon,
  CaretRightIcon,
  CaretUpIcon,
  ChatCircleIcon,
  CheckCircleIcon,
  CheckIcon,
  EyeIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  LightningIcon,
  ListChecksIcon,
  MagnifyingGlassIcon,
  ShieldCheckIcon,
  SparkleIcon,
  StopIcon,
  WarningCircleIcon,
  XCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { ElapsedTime } from "@/components/elapsed-time";
import { ForgeUserAvatar } from "@/components/forge-user-avatar";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { RelativeTime } from "@/components/relative-time";
import { SizedLabel } from "@/components/sized-label";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { taskRowLabels } from "@/features/activity/task-row-labels";
import { useAutomationHistoryDialog } from "@/features/automations/AutomationHistoryDialog";
import {
  OPEN_IN_NEW_TAB,
  OPEN_IN_NEW_TAB_HELD,
} from "@/features/repo-tabs/strings";
import { dropHeldActivation } from "@/features/repo-tabs/strip-focus";
import {
  keepThenAddTab,
  NEW_TAB_DEPARTURE,
  newTabAddBusy,
  useNewTabAddBusy,
} from "@/features/repo-tabs/use-tab-open";
import { useCloseSettled } from "@/features/repository/publish-confirm";
import { claimRepoOpen } from "@/features/repository/useOpenRepoByPath";
import {
  TASK_STOP_LABEL,
  TASK_STOP_REASON,
} from "@/features/terminal/task-stop-copy";
import { openAutomationResult } from "@/lib/automations/results";
import { clipTitle, clipTitleFromText } from "@/lib/clip-title";
import {
  openContextMenuFromKey,
  suppressContextMenu,
} from "@/lib/context-menu";
import { presentError } from "@/lib/error-summary";
import { focusIsLost } from "@/lib/focus-lost";
import { validateRepo } from "@/lib/git/api";
import { displayLogin } from "@/lib/git/bot-login";
import { normPath } from "@/lib/git/path";
import { repoIdentity } from "@/lib/git/repo-identity";
import type { RemoteLens, RepoInfo } from "@/lib/git/types";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { useMenuKeyFollowUpCanceller } from "@/lib/menu-key-follow-up";
import type { PrSection } from "@/lib/pulls/pr-section";
import { applyRepoLens } from "@/lib/repo-lens/queries";
import { captureDeparture } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import { useAiEnabled } from "@/lib/settings/queries";
import { useErrorDialog } from "@/lib/stores/error-dialog";
import {
  AI_NOTIFICATION_KINDS,
  type AppNotification,
  clearAllNotifications,
  clearNotification,
  clearNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  markNotificationsRead,
  type NotificationKind,
  type NotificationTarget,
  type NotificationTone,
  useNotifications,
} from "@/lib/stores/notifications";
import {
  cancelReview,
  type ReviewTask,
  resetReview,
  useReviewTasks,
} from "@/lib/stores/reviews";
import {
  type ActiveRun,
  dockTaskRuns,
  onScreenFolderKey,
  runningTaskRuns,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { isRepoTab, useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { formatDuration, validEpochMs } from "@/lib/time";
import { toastError } from "@/lib/toast";
import { cn } from "@/lib/utils";

/**
 * The header **Activity & Notifications** control — one stable, always-present
 * anchor (a bell that never vanishes, so a finished review is never a missed
 * click). Its popover has two zones:
 *
 * - **In progress** — live review runs (running / queued) with Cancel, then task
 *   runs with Stop. A finished review leaves for Notifications; a task that exited
 *   unseen stays, with Dismiss, until its folder's Tasks tab shows it.
 * - **Notifications** — a persistent, restart-surviving history of terminal
 *   events (review done, checks, PR approvals/comments, CI runs, agent sessions).
 *   Each row click-navigates to its source; unread rows carry a mint dot.
 *
 * {@link ActivityStrip} is the same control for the header-less screens (welcome
 * / settings / help), living in a thin bottom bar so a finished run stays
 * reachable there too.
 */
export function ActivityDock() {
  return <ActivityBell variant="header" />;
}

export function ActivityStrip() {
  const view = useUiStore((s) => s.view);
  const activityOpen = useUiStore((s) => s.activityOpen);
  const tasks = useReviewTasks();
  const notifs = useNotifications();
  const aiEnabled = useAiEnabled();
  const dockRuns = useTaskRunStore(dockTaskRuns);
  // The header dock already covers the repo view; the strip only fills in for
  // the header-less screens — when there's something to reach, OR when the
  // palette / hotkey opened the popover (so the bell + its empty state are
  // reachable even with an empty inbox on the welcome/settings/help screens).
  if (view === "repo") return null;
  const live = liveTasks(tasks);
  const stopped = stoppedTasks(tasks, aiEnabled);
  const visible = visibleNotifications(notifs, aiEnabled);
  if (
    live.length === 0 &&
    dockRuns.length === 0 &&
    stopped.length === 0 &&
    visible.length === 0 &&
    !activityOpen
  ) {
    return null;
  }
  return (
    // box-content: the trigger inside is h-7 too, so border-box would leave a
    // 27px content box and hang the child 0.5px past the viewport — the last
    // element in the h-screen column, so the document grows a window scrollbar.
    <div className="box-content flex h-7 shrink-0 items-center border-t bg-background px-1.5">
      <ActivityBell variant="strip" />
    </div>
  );
}

function liveTasks(tasks: ReviewTask[]): ReviewTask[] {
  return tasks.filter((t) => t.phase === "running" || t.phase === "queued");
}

/** Stopped automation runs — cancelled or failed rows that carry a `rerun`. The
 *  `rerun` presence is the discriminator: a manual panel run also reaches
 *  "cancelled"/"error" but never carries one, so it's kept out of the dock.
 *
 *  Every row here is an AI automation review by construction, so hiding AI
 *  features empties the zone outright. Live rows are NOT filtered — they hold the
 *  only Cancel an in-flight automation run has, so they stay until they settle. */
function stoppedTasks(tasks: ReviewTask[], aiEnabled: boolean): ReviewTask[] {
  if (!aiEnabled) return [];
  return tasks.filter(
    (t) => (t.phase === "cancelled" || t.phase === "error") && t.rerun,
  );
}

/** The inbox rows this dock shows. Hiding AI features drops AI-minted kinds from
 *  the render only — the records keep accruing, so the history is intact when AI
 *  is shown again. A kind the set doesn't name renders (hydrated rows from an
 *  older build are untrusted, and a forge event must never be mistaken for AI). */
function visibleNotifications(
  notifs: AppNotification[],
  aiEnabled: boolean,
): AppNotification[] {
  if (aiEnabled) return notifs;
  return notifs.filter((n) => !AI_NOTIFICATION_KINDS.has(n.kind));
}

function ActivityBell({ variant }: { variant: "header" | "strip" }) {
  const tasks = useReviewTasks();
  const notifs = useNotifications();
  const aiEnabled = useAiEnabled();
  // Open state lives in the UI store so the command palette / a hotkey can
  // toggle it (only one mount — header or strip — is on screen at a time).
  const open = useUiStore((s) => s.activityOpen);
  const setOpen = useUiStore((s) => s.setActivityOpen);
  // The badge counts what the panel will actually show: a hidden AI row must not
  // send the user to an inbox where the unread it promised isn't there.
  const unread = visibleNotifications(notifs, aiEnabled).reduce(
    (n, i) => (i.read ? n : n + 1),
    0,
  );
  // Task runs are never AI rows, so Hide AI leaves them counted.
  const running = useTaskRunStore(runningTaskRuns);
  const dockRuns = useTaskRunStore(dockTaskRuns);
  const live = liveTasks(tasks).length + running.length;
  const finished = dockRuns.filter((run) => run.status === "exited").length;
  const stopped = stoppedTasks(tasks, aiEnabled).length;

  const label = `Activity & notifications${
    unread > 0 ? ` · ${unread} unread` : ""
  }${live > 0 ? ` · ${live} in progress` : ""}${
    finished > 0 ? ` · ${finished} finished` : ""
  }${stopped > 0 ? ` · ${stopped} stopped` : ""}`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className="inline-flex h-7 items-center gap-1 rounded-none px-1.5 text-xs text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50 aria-expanded:bg-muted aria-expanded:text-foreground"
        aria-label={`${label}. Open the list.`}
        title={label}
      >
        {live > 0 ? (
          <Spinner className="size-4" />
        ) : (
          <BellIcon
            className="size-4"
            weight={unread > 0 ? "fill" : "regular"}
          />
        )}
        {unread > 0 && (
          <span className="min-w-4 rounded-full bg-primary px-1 text-center text-[10px] font-semibold text-primary-foreground leading-4 tabular-nums">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
        {/* Outlined, never the mint fill, so it can't read as unread. The
            trigger's label already says "N finished", so it stays hidden from
            assistive tech, and a narrow repo header can drop it. */}
        {finished > 0 && (
          <span
            data-finished-chip
            aria-hidden="true"
            className="inline-flex min-w-4 items-center gap-0.5 rounded-full border border-border px-1 text-center text-[10px] font-semibold text-muted-foreground leading-4 tabular-nums @max-5xl/repo-header:hidden"
          >
            <CheckIcon className="size-2.5" weight="bold" aria-hidden />
            {finished > 99 ? "99+" : finished}
          </span>
        )}
        {variant === "strip" && <CaretUpIcon className="size-3" />}
      </PopoverTrigger>
      <PopoverContent
        side={variant === "header" ? "bottom" : "top"}
        align={variant === "header" ? "end" : "start"}
        sideOffset={6}
        className="w-96 gap-0 p-0"
      >
        <ActivityPanel onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

/** Click generation. Module-scoped because the panel unmounts as the click closes
 *  the popover: against a component ref, a continuation from a previous mount
 *  would compare with a fresh counter, pass its own check, and navigate the app by
 *  itself. Read only from handlers and continuations, never in render. */
let clickGen = 0;

type RoutedTarget = Extract<
  NotificationTarget,
  { type: "pr" | "run" | "agent" | "repo" }
>;

/** Whether a notification's plain click opens a repository, so "Open in new
 *  tab" applies to it; `navigate` routes exactly these. A positive list: a
 *  hydrated row can carry a target type this build does not route. */
function opensRepository(
  target: NotificationTarget | undefined,
): target is RoutedTarget {
  const type = target?.type;
  return type === "pr" || type === "run" || type === "agent" || type === "repo";
}

/** The menu labels of two icon-only row buttons. */
const CLEAR_ROW_LABEL = "Clear";
const DISMISS_ROW_LABEL = "Dismiss";

/** The Menu key and Shift+F10 on a row's own button open that row's menu. A
 *  press with Ctrl, Meta or Alt held is left alone. Answers whether it acted. */
function openRowMenuFromKey(
  e: KeyboardEvent<HTMLButtonElement>,
  armMenuKeyFollowUp: () => void,
): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return false;
  e.preventDefault();
  openContextMenuFromKey(e.currentTarget);
  if (e.key === "ContextMenu") armMenuKeyFollowUp();
  return true;
}

/** A notification's own action: marks the row read (it's now acted on), then
 *  fires. The popover stays open and the row in place: the fresh run registers
 *  an "In progress" row in this same panel, and the notification is history. */
function runNotificationAction(n: AppNotification) {
  markNotificationRead(n.id);
  n.action?.run();
}

/** A live checkout a notification can be opened in. */
interface LiveTarget {
  repoPath: string;
  repoName: string;
}

/** How far down the repo list the last rung looks. The scan is serial git work
 *  behind an already-closed popover, so a match further back than this would read
 *  as a dead click. */
const MAX_RECENTS_SCANNED = 10;

/** Split a path's parent off, or null when it has none — the identity key is the
 *  repo's common git dir, so its parent is the main working tree. */
function parentDir(p: string): string | null {
  const cut = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return cut > 0 ? p.slice(0, cut) : null;
}

/** Whether a live checkout is the repository `stamp` names. Three-valued because
 *  `repoIdentity` answers from memory or with a path stand-in rather than
 *  rejecting, so that equality is UNKNOWN, never a mismatch. Resolve only paths
 *  `validateRepo` has proven live: a dead one's answer is not a fresh fact.
 *  Casefolded `normPath` and the resolver's shared bounded memo are both the
 *  app-wide identity idiom — diverging from either navigates by an identity no
 *  store keys on. */
async function identityVerdict(
  repoPath: string,
  stamp: string,
): Promise<"match" | "mismatch" | "unknown"> {
  const id = await repoIdentity(repoPath);
  if (normPath(id) === normPath(repoPath)) return "unknown";
  return normPath(id) === normPath(stamp) ? "match" : "mismatch";
}

/**
 * Resolve a live checkout for `n`. Its `repoPath` is the checkout captured at emit
 * time, so a worktree removed since turns every row from it into a dangling
 * pointer — following it opens the app in a directory that no longer exists.
 * `repoId` (the worktree-stable identity key) is what survives that, so the ladder
 * tries: the captured path, the repo on screen, the main checkout, then the repo
 * list. Answers null when nothing live matches, which the caller reports instead
 * of navigating — a refusal performs no git work and writes no state.
 *
 * `superseded` is consulted after every await: a later click must not have its
 * navigation stomped by an earlier one settling. Every comparison goes through
 * `normPath` — the keys are forward-slashed as git prints them while the ui store
 * holds `validate_repo`'s backslashed spelling, and Windows compares paths
 * case-insensitively.
 */
async function resolveLiveTarget(
  n: AppNotification,
  superseded: () => boolean,
): Promise<LiveTarget | null> {
  // Hydrated rows are untrusted, so narrow at use; a row from before the field
  // existed carries none and can only take the captured path or be refused.
  const stamp = typeof n.repoId === "string" ? n.repoId : undefined;
  const captured = await validateRepo(n.repoPath).catch(() => null);
  if (superseded()) return null;
  if (captured) {
    if (stamp === undefined) {
      // With no identity to check, only the stored folder itself is that
      // repository: git's walk-up answers an ENCLOSING repo for a folder that
      // is no longer one, and its pull requests and runs are someone else's.
      if (normPath(captured.root) !== normPath(n.repoPath)) return null;
      return { repoPath: captured.root, repoName: captured.name };
    }
    // Belt check: a folder recreated at the same path is a DIFFERENT repository,
    // so a mismatch falls into the ladder. An unknown identity stands only for the
    // stored folder itself; an enclosing root the walk-up found must match.
    const verdict = await identityVerdict(captured.root, stamp);
    if (superseded()) return null;
    const sameFolder = normPath(captured.root) === normPath(n.repoPath);
    if (verdict === "match" || (verdict === "unknown" && sameFolder)) {
      return { repoPath: captured.root, repoName: captured.name };
    }
  }
  if (stamp === undefined) return null;

  // The repo on screen, retargeted in place: passing the ui store's own spelling
  // keeps the navigators' repo compare equal, so no CROSS_REPO_RESET fires and
  // the user's other selections survive. Validated first — it may ITSELF be the
  // deleted worktree, and the resolver must only ever see a live path.
  const cur = useUiStore.getState().repoPath;
  // The first rung found the stored folder resolving to an enclosing repository,
  // and the identity memo can still answer the stamp for that dead path, so the
  // same folder on screen is not taken here (the stored folder only).
  const storedFolderGone =
    captured !== null &&
    normPath(captured.root) !== normPath(n.repoPath) &&
    cur !== null &&
    normPath(cur) === normPath(n.repoPath);
  if (cur && !storedFolderGone) {
    const info = await validateRepo(cur).catch(() => null);
    if (superseded()) return null;
    if (info) {
      const verdict = await identityVerdict(cur, stamp);
      if (superseded()) return null;
      if (verdict === "match") {
        return {
          repoPath: cur,
          repoName: useUiStore.getState().repoName ?? info.name,
        };
      }
    }
  }

  // The main checkout, whose working tree is the identity key's parent. Navigate
  // with the RETURNED root, never the raw parent: identity keys are
  // forward-slashed while the ui store holds the backslashed spelling, and a
  // mismatched target reads as a repo switch — firing a CROSS_REPO_RESET and
  // re-keying every path-keyed derivative. Proven like any other candidate, since
  // `validate_repo` walks UPWARD and can answer an enclosing repo.
  const main = parentDir(stamp);
  if (main) {
    const info = await validateRepo(main).catch(() => null);
    if (superseded()) return null;
    if (info) {
      const verdict = await identityVerdict(info.root, stamp);
      if (superseded()) return null;
      if (verdict === "match") {
        return { repoPath: info.root, repoName: info.name };
      }
    }
  }

  // Any other clone in the repo list, most recent first.
  const recents = await loadSettings()
    .then((s) => s.recentRepos.slice(0, MAX_RECENTS_SCANNED))
    .catch(() => []);
  if (superseded()) return null;
  for (const entry of recents) {
    const info = await validateRepo(entry.path).catch(() => null);
    if (superseded()) return null;
    if (!info) continue;
    const verdict = await identityVerdict(info.root, stamp);
    if (superseded()) return null;
    if (verdict === "match") {
      return { repoPath: info.root, repoName: info.name };
    }
  }
  return null;
}

function ActivityPanel({ onClose }: { onClose: () => void }) {
  const tasks = useReviewTasks();
  const notifs = useNotifications();
  const repoPath = useUiStore((s) => s.repoPath);
  const queryClient = useQueryClient();
  const openPr = useUiStore((s) => s.openPr);
  const openRun = useUiStore((s) => s.openRun);
  const openAgentTab = useUiStore((s) => s.openAgentTab);
  const openRepoView = useUiStore((s) => s.openRepoView);
  const openHistory = useAutomationHistoryDialog((s) => s.open);
  const aiEnabled = useAiEnabled();
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dockRuns = useTaskRunStore(dockTaskRuns);
  const liveListRef = useRef<HTMLDivElement>(null);
  // Always rendered, so the popup is reachable after the last live row leaves.
  const notifHeaderRef = useRef<HTMLDivElement>(null);
  // The live row that last held focus, and the row keys of the last commit.
  const lastLiveKey = useRef<string | null>(null);
  const prevLiveKeys = useRef<string[]>([]);
  // Each list's menu: the row it was opened on, its open state (a closing menu
  // keeps the label clicked) and its settled close, which Clear and Dismiss
  // wait for so the menu's focus return never lands on a removed row.
  const [liveMenuKey, setLiveMenuKey] = useState<string | null>(null);
  const [notifMenuId, setNotifMenuId] = useState<string | null>(null);
  const [liveMenuOpen, setLiveMenuOpen] = useState(false);
  const [notifMenuOpen, setNotifMenuOpen] = useState(false);
  const liveMenuClose = useCloseSettled(liveMenuOpen);
  const notifMenuClose = useCloseSettled(notifMenuOpen);
  const newTabBusy = useNewTabAddBusy();
  const armMenuKeyFollowUp = useMenuKeyFollowUpCanceller();
  const onRowMenuKey = (e: KeyboardEvent<HTMLButtonElement>) =>
    openRowMenuFromKey(e, armMenuKeyFollowUp);
  const [pendingClears, setPendingClears] = useState<string[]>([]);
  // `panelMounted` is read only by a menu Clear's continuation: the dock can
  // close before that menu's close settles, and an unmounted panel's queue
  // never runs. A Clear the panel accepted stays in `acceptedClears` until its
  // queue ran, so an unmount before that commit still clears it.
  const panelMounted = useRef(false);
  const acceptedClears = useRef(new Set<string>());
  useEffect(() => {
    panelMounted.current = true;
    const accepted = acceptedClears.current;
    return () => {
      panelMounted.current = false;
      for (const id of accepted) clearNotification(id);
      accepted.clear();
    };
  }, []);

  const live = liveTasks(tasks);
  const openKey = useUiStore(onScreenFolderKey);
  const runLabels = taskRowLabels(dockRuns);
  // Reviews keep their own order; task rows follow, oldest first.
  const rows: LiveRow[] = [
    ...live.map(
      (task): LiveRow => ({
        kind: "review",
        key: `review-${task.key}`,
        task,
      }),
    ),
    ...dockRuns.map(
      (run, i): LiveRow => ({
        kind: "task",
        key: `task-${taskFolderKey(run.folder)}`,
        run,
        label: runLabels[i],
      }),
    ),
  ];
  const liveKeys = rows.map((row) => row.key).join("\n");
  const stopped = stoppedTasks(tasks, aiEnabled);
  const visible = visibleNotifications(notifs, aiEnabled);
  // Queue position per lane (local + cloud run independently), FIFO by seq.
  const queuePos = new Map<string, number>();
  for (const isLocal of [true, false]) {
    live
      .filter((t) => t.phase === "queued" && t.local === isLocal)
      .sort((a, b) => a.seq - b.seq)
      .forEach((t, i) => queuePos.set(t.key, i + 1));
  }

  const navigate = (n: AppNotification, newTab = false) => {
    const t = n.target;
    // Claimed before the first await AND before every early return, so each click
    // supersedes a pending one. The store's `interactionEpoch` is the other half of
    // the guard: every user navigation or selection action bumps it, so a settled
    // continuation strands instead of yanking the user off a newer choice of theirs.
    // The navigators bump only AFTER the final check below, so this click's own
    // landing can't strand itself — a popover click that goes on to navigate is one
    // user action, counted once.
    const gen = ++clickGen;
    const startEpoch = useUiStore.getState().interactionEpoch;
    // Synchronous, ahead of the awaits: the popover closes on the click itself,
    // never a resolution later.
    onClose();
    if (t?.type === "automation-result") {
      if (typeof t.id === "string") {
        markNotificationRead(n.id);
        // The stamped identity is the store key the result was written under, so
        // a result stays readable after its checkout is gone.
        void openAutomationResult(
          n.repoPath,
          t.id,
          typeof n.repoId === "string" ? n.repoId : undefined,
        );
      }
      return;
    }
    if (!opensRepository(t)) {
      // Nowhere to navigate (no target, or a kind this build doesn't route) —
      // the click is still an acknowledgement, as it has always been.
      markNotificationRead(n.id);
      return;
    }
    // Claimed here, before the first await but after the arms that never open
    // a repo, so only a navigating click retires a pending open (the picker, a
    // held jump); one claimed during the resolve retires this click in turn.
    // Read only ahead of the navigator call, never in its `stillValid`: the
    // navigator claims again, which would retire this one.
    const claimed = claimRepoOpen();
    const departure = newTab
      ? NEW_TAB_DEPARTURE
      : captureDeparture(useUiStore.getState().repoPath);
    const superseded = () =>
      gen !== clickGen ||
      useUiStore.getState().interactionEpoch !== startEpoch ||
      !claimed();
    void (async () => {
      const target = await resolveLiveTarget(n, superseded);
      // A new-tab jump adds the target's tab before the check below, which then
      // also covers that wait; a late or failed add opens nothing.
      let tabReady = true;
      if (newTab && target !== null && !superseded()) {
        const tab = await keepThenAddTab({
          path: target.repoPath,
          name: target.repoName,
        });
        tabReady = tab !== "late" && tab !== "failed";
      }
      if (superseded()) return;
      if (!target) {
        // Unread by design: the row is the retry affordance once the user has a
        // checkout of that repo open again.
        toast.info(
          `The checkout for ${n.repoName} no longer exists, and no other copy was found — nothing was opened.`,
        );
        return;
      }
      if (!tabReady) return;
      // The check above covers SCHEDULING this landing; `stillValid` re-checks when
      // the navigator applies it, which can be after the call returns (crossfaded
      // or not) — generation for a later notification click, epoch for any OTHER
      // user action in that window. The epoch is comparable only because
      // the navigator hands back the value its own synchronous bump produced; this
      // landing's beforeSelect (the lens apply) never bumps.
      const stillValid = (epochAtRequest: number) =>
        gen === clickGen &&
        useUiStore.getState().interactionEpoch === epochAtRequest;
      // Every arm below marks the row read only through `onApplied`, so it
      // reads once its landing applies: a dirty Settings can hold the jump and
      // Keep editing cancel it, a superseded landing never applies, and an
      // agent or named-tab landing redirected to the first shown tab skips it,
      // so in each case the row stays the retry.
      if (t.type === "run") {
        openRun({
          ...target,
          runId: t.runId,
          carryHistory: true,
          stillValid,
          departure,
          onApplied: () => markNotificationRead(n.id),
        });
        return;
      }
      if (t.type === "agent") {
        openAgentTab({
          ...target,
          carryHistory: true,
          stillValid,
          departure,
          onApplied: () => markNotificationRead(n.id),
        });
        return;
      }
      if (t.type === "repo") {
        openRepoView({
          ...target,
          tab: isRepoTab(t.tab) ? t.tab : undefined,
          carryHistory: true,
          stillValid,
          departure,
          onApplied: () => markNotificationRead(n.id),
        });
        return;
      }
      // Land under the lens the event happened under — a fork's two lenses
      // surface different pull requests at the same ref. Session-only
      // (`persist: false`): a click is navigation, not a choice of lens, so the
      // switcher's stored preference is what later sessions still open on.
      // Only for REMOTE rows — a local PR is lens-independent, so applying one
      // there would be a side effect its navigation never implied. Hydrated
      // rows are untrusted, so narrow the stored value the way the lens reader
      // does; a row from before the field existed carries none and keeps
      // today's behavior (whichever lens the repo already sits on). Keyed on the
      // RESOLVED checkout — the lens cache is per checkout path, so writing it
      // under the captured one is a key nothing reads; every rung of the ladder
      // shares this repo's common git dir, so the lens stays meaningful.
      let applyLens: (() => void) | undefined;
      if (t.kind === "remote" && t.lens !== undefined) {
        const lens: RemoteLens = t.lens === "upstream" ? "upstream" : "origin";
        applyLens = () =>
          applyRepoLens(queryClient, target.repoPath, lens, {
            // A sibling selection minted under the other lens would outlive the
            // flip; openPr's own set lands this PR in the same commit.
            clearSelections: true,
            persist: false,
          });
      }
      openPr({
        ...target,
        kind: t.kind,
        ref: t.ref,
        section: KIND_SECTION[n.kind as NotificationKind] ?? null,
        // Hydrated rows are untrusted here too — a non-string can't address a
        // review card, so it reads as "no reveal" rather than travelling on.
        reviewId: typeof t.reviewId === "string" ? t.reviewId : null,
        // Run inside openPr's view-transition callback, so the lens and the
        // selection reach the same commit; applied here it would land a render
        // early and fetch the new lens against the OLD number.
        beforeSelect: applyLens,
        carryHistory: true,
        stillValid,
        departure,
        onApplied: () => markNotificationRead(n.id),
      });
    })().catch(() => {
      // best-effort — an unexpected throw degrades the click to a no-op
    });
  };

  // A task row opens its run's folder on the Tasks tab, guarded like `navigate`
  // on the same click generation. The folder is validated first: openRepoView
  // checks none, so a deleted one would open the repository view on a dead path.
  const openTaskRun = (run: ActiveRun, newTab = false) => {
    const gen = ++clickGen;
    const startEpoch = useUiStore.getState().interactionEpoch;
    onClose();
    const claimed = claimRepoOpen();
    const departure = newTab
      ? NEW_TAB_DEPARTURE
      : captureDeparture(useUiStore.getState().repoPath);
    const superseded = () =>
      gen !== clickGen ||
      useUiStore.getState().interactionEpoch !== startEpoch ||
      !claimed();
    const missing = () =>
      toast.info(
        `The folder for ${run.repoName} is missing or is no longer a Git repository, so nothing was opened.`,
      );
    void (async () => {
      let info: RepoInfo;
      try {
        info = await validateRepo(run.folder);
      } catch (e) {
        if (superseded()) return;
        // Only a folder the backend answered is no repository is gone; any
        // other failure says what went wrong instead.
        if (isAppError(e) && e.kind === "notARepo") missing();
        else toastError(e);
        return;
      }
      // As in `navigate`: the add runs before the check, which covers its wait.
      let tabReady = true;
      if (
        newTab &&
        taskFolderKey(info.root) === taskFolderKey(run.folder) &&
        !superseded()
      ) {
        const tab = await keepThenAddTab({
          path: info.root,
          name: run.repoName,
        });
        tabReady = tab !== "late" && tab !== "failed";
      }
      if (superseded()) return;
      const key = taskFolderKey(run.folder);
      // A walk-up to an enclosing repository is not the run's folder either.
      if (taskFolderKey(info.root) !== key) {
        missing();
        return;
      }
      if (!tabReady) return;
      // The folder on screen keeps the store's own spelling, so the navigator's
      // repo compare stays equal and no CROSS_REPO_RESET fires.
      const cur = useUiStore.getState();
      const target =
        cur.repoPath !== null && taskFolderKey(cur.repoPath) === key
          ? { repoPath: cur.repoPath, repoName: cur.repoName ?? run.repoName }
          : { repoPath: info.root, repoName: run.repoName };
      const stillValid = (epochAtRequest: number) =>
        gen === clickGen &&
        useUiStore.getState().interactionEpoch === epochAtRequest;
      openRepoView({
        ...target,
        tab: "tasks",
        carryHistory: true,
        stillValid,
        departure,
      });
    })().catch(() => {
      // best-effort — an unexpected throw degrades the click to a no-op
    });
  };

  // A live row leaving with focus inside it (a dismiss, a stop's exit, a clear,
  // a settled review) hands focus to the row now at its index, else the one
  // before, else the popup. It only ever takes lost focus.
  useLayoutEffect(() => {
    const keys = liveKeys === "" ? [] : liveKeys.split("\n");
    const prev = prevLiveKeys.current;
    prevLiveKeys.current = keys;
    const gone = lastLiveKey.current;
    if (gone === null || keys.includes(gone)) return;
    lastLiveKey.current = null;
    if (!useUiStore.getState().activityOpen || !focusIsLost()) return;
    const landing = keys[Math.min(prev.indexOf(gone), keys.length - 1)];
    const row =
      landing === undefined
        ? null
        : liveListRef.current?.querySelector<HTMLElement>(
            `[data-row="${CSS.escape(landing)}"]`,
          );
    if (row) row.focus();
    else
      notifHeaderRef.current
        ?.closest<HTMLElement>('[data-slot="popover-content"]')
        ?.focus();
  }, [liveKeys]);

  // The arrow cursor is DOM focus: the active row is the one holding it, so the
  // arrows also work from a row's own action button.
  const onLiveKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at =
      e.target instanceof Element
        ? e.target.closest("[data-live-row]")?.getAttribute("data-live-row")
        : null;
    listKeyboardNav({
      items: rows,
      activeIndex: rows.findIndex((row) => row.key === at),
      onActivate: () => undefined,
      rowKey: (row) => row.key,
    })(e);
  };

  // A middle press anywhere in a list never starts autoscroll. Containment is
  // read from the DOM: React events also bubble out of portals.
  const preventMiddlePress = (e: MouseEvent<HTMLDivElement>) => {
    if (
      e.button === 1 &&
      e.target instanceof Node &&
      e.currentTarget.contains(e.target)
    )
      e.preventDefault();
  };
  /** The row a middle-click released on, when it is a row's own `[data-row]`
   *  in this list and no tab add is running; never an inner button's. */
  const middleClickedRow = (e: MouseEvent<HTMLDivElement>) => {
    if (e.button !== 1 || !(e.target instanceof Element)) return null;
    const row = e.target.closest("[data-row]");
    if (row === null || !e.currentTarget.contains(row) || newTabAddBusy())
      return null;
    return row.getAttribute("data-row");
  };
  const onLiveAuxClick = (e: MouseEvent<HTMLDivElement>) => {
    const key = middleClickedRow(e);
    const row = rows.find((r) => r.key === key);
    if (row?.kind !== "task") return;
    e.preventDefault();
    openTaskRun(row.run, true);
  };
  const onNotificationAuxClick = (e: MouseEvent<HTMLDivElement>) => {
    const id = middleClickedRow(e);
    const n = visible.find((v) => v.id === id);
    if (n === undefined || !opensRepository(n.target)) return;
    e.preventDefault();
    navigate(n, true);
  };

  const dockPopup = () =>
    notifHeaderRef.current?.closest<HTMLElement>(
      '[data-slot="popover-content"]',
    );
  const focusPopupIfLost = () => {
    if (focusIsLost()) dockPopup()?.focus();
  };
  // Focus in a cleared row, lost, or on the popup moves BEFORE the removal to
  // the first row left after the last cleared one, else the nearest before it:
  // the popover refocuses its popup, twice, when a focused row is removed.
  const deleteRows = (ids: string[]) => {
    const at = ids
      .map((id) => visible.findIndex((n) => n.id === id))
      .filter((i) => i >= 0);
    if (at.length === 0) return;
    const gone = new Set(ids);
    const after = visible
      .slice(Math.max(...at) + 1)
      .find((n) => !gone.has(n.id));
    const before = visible
      .slice(0, Math.max(...at))
      .findLast((n) => !gone.has(n.id));
    const nextId = (after ?? before)?.id ?? null;
    const into = document.activeElement;
    const inCleared = gone.has(
      into
        ?.closest("[data-notification-row]")
        ?.getAttribute("data-notification-row") ?? "",
    );
    if (nextId && (inCleared || focusIsLost() || into === dockPopup()))
      listRef.current
        ?.querySelector<HTMLElement>(`[data-row="${CSS.escape(nextId)}"]`)
        ?.focus();
    for (const i of at) clearNotification(visible[i].id);
    setFocusedId(nextId);
    if (!nextId) requestAnimationFrame(focusPopupIfLost);
  };
  const handleDelete = (id: string) => deleteRows([id]);

  // The menu's Clear acts once its menu has closed, and only on rows still
  // listed then: another route may have cleared one meanwhile. Closes settled
  // in one frame land together, so the commit takes every Clear queued so far.
  const clearListed = useEffectEvent((ids: string[]) => {
    deleteRows(
      [...new Set(ids)].filter((id) => visible.some((n) => n.id === id)),
    );
  });
  useEffect(() => {
    if (pendingClears.length === 0) return;
    // Clears only append, so the ids taken are a prefix of the queue: dropping
    // that many keeps one appended after this commit for the next run.
    setPendingClears((ids) => ids.slice(pendingClears.length));
    clearListed(pendingClears);
    for (const id of pendingClears) acceptedClears.current.delete(id);
  }, [pendingClears]);

  /** The task row `target` sits in; a review row and the space between rows
   *  have no menu. */
  const liveMenuRowAt = (target: EventTarget | null | undefined) => {
    const key =
      target instanceof Element
        ? target.closest("[data-live-row]")?.getAttribute("data-live-row")
        : null;
    const row = rows.find((r) => r.key === key);
    return row?.kind === "task" ? row.key : null;
  };
  /** The notification row `target` sits in, none inside an expanded detail. */
  const notifMenuRowAt = (target: EventTarget | null | undefined) => {
    const at = target instanceof Element ? target : null;
    if (at?.closest("[data-notification-detail]")) return null;
    const id = at
      ?.closest("[data-notification-row]")
      ?.getAttribute("data-notification-row");
    return visible.find((v) => v.id === id)?.id ?? null;
  };
  const onLiveContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    if (liveMenuRowAt(e.target) === null) suppressContextMenu(e);
  };
  // Every notification row has a menu. Text selected in an expanded detail
  // keeps the native menu, so a press there neither opens nor prevents.
  const onNotificationContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    if (
      e.target instanceof Element &&
      e.target.closest("[data-notification-detail]")
    )
      e.stopPropagation();
    else if (notifMenuRowAt(e.target) === null) suppressContextMenu(e);
  };
  const liveMenuRow = rows.find((row) => row.key === liveMenuKey);
  const menuRun = liveMenuRow?.kind === "task" ? liveMenuRow.run : null;
  const menuRunAction = RUN_ACTION[menuRun ? runActionKind(menuRun) : "stop"];
  const menuNotif = visible.find((n) => n.id === notifMenuId);
  // A menu whose row leaves while it is open (a task its folder's tab showed, a
  // row cleared elsewhere) closes, and lost focus goes to the popup a frame
  // later: a root that unmounted with its list never reports its close. A menu
  // still closing keeps focus until its close settles.
  const liveMenuLeft = liveMenuOpen && menuRun === null;
  const notifMenuLeft = notifMenuOpen && menuNotif === undefined;
  const closeLeftMenu = useEffectEvent((live: boolean) => {
    (live ? setLiveMenuOpen : setNotifMenuOpen)(false);
    const settled = live ? liveMenuClose : notifMenuClose;
    requestAnimationFrame(focusPopupIfLost);
    void settled.waitClosed().then(focusPopupIfLost);
  });
  useLayoutEffect(() => {
    if (liveMenuLeft) closeLeftMenu(true);
  }, [liveMenuLeft]);
  useLayoutEffect(() => {
    if (notifMenuLeft) closeLeftMenu(false);
  }, [notifMenuLeft]);
  const liveNewTabHeld = liveMenuOpen && newTabBusy;
  const notifNewTabHeld = notifMenuOpen && newTabBusy;
  // The task's action from its menu, on the folder and token read at the click:
  // Stop runs at once, as its button does; Dismiss removes the row, so it waits
  // for the close. The store ignores a token whose run has left or been replaced.
  const runFromMenu = (run: ActiveRun) => {
    const kind = runActionKind(run);
    const press = RUN_ACTION[kind].press;
    if (press === null) return;
    const { folder, token } = run;
    if (kind === "dismiss")
      void liveMenuClose.waitClosed().then(() => press(folder, token));
    else press(folder, token);
  };

  // Close FIRST, as Automation history does: the popover's focus return to its
  // trigger would otherwise steal focus from the dialog opening over it.
  const openDetails = (summary: string, detail: string) => {
    onClose();
    useErrorDialog.getState().open({
      label: null,
      summary,
      fullText: detail,
      long: true,
    });
  };

  const onListKeyDown = listKeyboardNav({
    items: visible,
    activeIndex: focusedId ? visible.findIndex((n) => n.id === focusedId) : -1,
    onActivate: (n) => setFocusedId(n.id),
    rowKey: (n) => n.id,
  });

  // Bulk actions reach only what's on screen: while AI rows are hidden they run
  // id-scoped, so pressing Clear all can't wipe history the user can't see. With
  // nothing filtered out the blanket store actions stay, which also catch a row
  // that arrived between this render and the click.
  const markAllVisibleRead = () => {
    if (aiEnabled) markAllNotificationsRead();
    else markNotificationsRead(visible.map((n) => n.id));
  };
  const clearAllVisible = () => {
    if (aiEnabled) clearAllNotifications();
    else clearNotifications(visible.map((n) => n.id));
  };

  return (
    <>
      {rows.length > 0 && (
        <div className="border-b">
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-xs font-medium">In progress</span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {rows.length}
            </span>
          </div>
          <ContextMenu
            open={liveMenuOpen}
            onOpenChange={(open, details) => {
              // Every route opens here with the event that opened it (a long
              // press's touchstart included); no listed task row under it
              // means no menu, refused before the popup mounts.
              if (open) {
                const key = liveMenuRowAt(details.event?.target);
                if (key === null) {
                  details.cancel();
                  return;
                }
                setLiveMenuKey(key);
              }
              setLiveMenuOpen(open);
            }}
            onOpenChangeComplete={liveMenuClose.onOpenChangeComplete}
          >
            <ContextMenuTrigger
              render={
                <div
                  className="contents"
                  onContextMenuCapture={onLiveContextMenu}
                />
              }
            >
              <div
                ref={liveListRef}
                className="max-h-44 overflow-y-auto"
                onKeyDown={onLiveKeyDown}
                onMouseDown={preventMiddlePress}
                onAuxClick={onLiveAuxClick}
                onFocus={(e) => {
                  lastLiveKey.current =
                    e.target
                      .closest("[data-live-row]")
                      ?.getAttribute("data-live-row") ?? null;
                }}
                onBlur={(e) => {
                  // A removed node sends no reliable focus-out, so only a move to
                  // somewhere else outside the list forgets the row.
                  if (
                    e.relatedTarget instanceof Element &&
                    !e.currentTarget.contains(e.relatedTarget)
                  )
                    lastLiveKey.current = null;
                }}
              >
                {rows.map((row) =>
                  row.kind === "review" ? (
                    <LiveTaskRow
                      key={row.key}
                      rowKey={row.key}
                      task={row.task}
                      crossRepo={row.task.target.repoPath !== repoPath}
                      queuePosition={
                        row.task.phase === "queued"
                          ? (queuePos.get(row.task.key) ?? 0)
                          : 0
                      }
                    />
                  ) : (
                    <TaskRunRow
                      key={row.key}
                      rowKey={row.key}
                      run={row.run}
                      label={row.label}
                      onScreen={taskFolderKey(row.run.folder) === openKey}
                      onOpen={openTaskRun}
                      onMenuKey={onRowMenuKey}
                    />
                  ),
                )}
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent className="min-w-44">
              {menuRun && (
                <>
                  <ContextMenuItem
                    className={MENU_HELD_ROW_CLASS}
                    disabled={liveNewTabHeld}
                    onClick={() => openTaskRun(menuRun, true)}
                    onKeyDown={dropHeldActivation}
                  >
                    {liveNewTabHeld ? OPEN_IN_NEW_TAB_HELD : OPEN_IN_NEW_TAB}
                  </ContextMenuItem>
                  <ContextMenuItem
                    className={MENU_HELD_ROW_CLASS}
                    disabled={menuRunAction.press === null}
                    onClick={() => runFromMenu(menuRun)}
                    onKeyDown={dropHeldActivation}
                  >
                    {menuRunAction.menuLabel}
                  </ContextMenuItem>
                </>
              )}
            </ContextMenuContent>
          </ContextMenu>
        </div>
      )}

      {stopped.length > 0 && (
        <div className="border-b">
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-xs font-medium">Stopped</span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {stopped.length}
            </span>
          </div>
          <div className="max-h-44 overflow-y-auto">
            {stopped.map((task) => (
              <StoppedTaskRow
                key={task.key}
                task={task}
                crossRepo={task.target.repoPath !== repoPath}
                onOpenDetails={openDetails}
              />
            ))}
          </div>
        </div>
      )}

      <div
        ref={notifHeaderRef}
        className="flex items-center justify-between px-3 py-2"
      >
        <span className="text-xs font-medium">Notifications</span>
        {visible.length > 0 && (
          <div className="-mr-1 flex items-center gap-0.5">
            <Button variant="ghost" size="xs" onClick={markAllVisibleRead}>
              Mark all read
            </Button>
            <Button variant="ghost" size="xs" onClick={clearAllVisible}>
              Clear all
            </Button>
          </div>
        )}
      </div>

      {visible.length === 0 ? (
        <div className="px-3 pt-1 pb-6 text-center">
          <p className="text-xs font-medium">You're all caught up</p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {aiEnabled
              ? "Finished reviews, PR activity, checks, and completed runs show up here so you never miss one."
              : "PR activity, checks, and completed runs show up here so you never miss one."}
          </p>
        </div>
      ) : (
        <ContextMenu
          open={notifMenuOpen}
          onOpenChange={(open, details) => {
            if (open) {
              const id = notifMenuRowAt(details.event?.target);
              if (id === null) {
                details.cancel();
                return;
              }
              setNotifMenuId(id);
            }
            setNotifMenuOpen(open);
          }}
          onOpenChangeComplete={notifMenuClose.onOpenChangeComplete}
        >
          <ContextMenuTrigger
            render={
              <div
                className="contents"
                onContextMenuCapture={onNotificationContextMenu}
              />
            }
          >
            <div
              ref={listRef}
              className="max-h-80 overflow-y-auto outline-none"
              onKeyDown={(e) => {
                // Keys from inside an expanded detail block belong to that scroller;
                // list nav ignores every one of them.
                if (
                  e.target instanceof Element &&
                  e.target.closest("[data-notification-detail]")
                )
                  return;
                onListKeyDown(e);
              }}
              onMouseDown={preventMiddlePress}
              onAuxClick={onNotificationAuxClick}
            >
              {visible.map((n) => (
                <NotificationRow
                  key={n.id}
                  n={n}
                  onNavigate={() => navigate(n)}
                  onDelete={() => handleDelete(n.id)}
                  onMenuKey={onRowMenuKey}
                  onOpenDetails={(detail) => openDetails(n.title, detail)}
                />
              ))}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent className="min-w-44">
            {menuNotif && (
              <>
                {opensRepository(menuNotif.target) && (
                  <ContextMenuItem
                    className={MENU_HELD_ROW_CLASS}
                    disabled={notifNewTabHeld}
                    onClick={() => navigate(menuNotif, true)}
                    onKeyDown={dropHeldActivation}
                  >
                    {notifNewTabHeld ? OPEN_IN_NEW_TAB_HELD : OPEN_IN_NEW_TAB}
                  </ContextMenuItem>
                )}
                {menuNotif.action && (
                  <ContextMenuItem
                    onClick={() => runNotificationAction(menuNotif)}
                    onKeyDown={dropHeldActivation}
                  >
                    {menuNotif.action.label}
                  </ContextMenuItem>
                )}
                <ContextMenuItem
                  onClick={() => {
                    const id = menuNotif.id;
                    void notifMenuClose.waitClosed().then(() => {
                      // A gone panel has no rows to hand focus between.
                      if (panelMounted.current) {
                        acceptedClears.current.add(id);
                        setPendingClears((ids) => [...ids, id]);
                      } else clearNotification(id);
                    });
                  }}
                  onKeyDown={dropHeldActivation}
                >
                  {CLEAR_ROW_LABEL}
                </ContextMenuItem>
              </>
            )}
          </ContextMenuContent>
        </ContextMenu>
      )}

      {/* The dock's one way into the automation decision log. Needs a current
          repo: the strip variant renders on welcome/settings/help, where a
          repo-scoped dialog would have nothing to open. */}
      {aiEnabled && repoPath && (
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-between border-t px-3 text-muted-foreground"
          onClick={() => {
            // Close FIRST: Base UI returns focus to the popover's trigger as it
            // unwinds, which would steal it from a dialog opened before that.
            onClose();
            openHistory(repoPath);
          }}
        >
          Automation history
          <CaretRightIcon />
        </Button>
      )}
    </>
  );
}

/** One row of the In progress list: a live review or a task run. */
type LiveRow =
  | { kind: "review"; key: string; task: ReviewTask }
  | { kind: "task"; key: string; run: ActiveRun; label: string };

function LiveTaskRow({
  rowKey,
  task,
  crossRepo,
  queuePosition,
}: {
  rowKey: string;
  task: ReviewTask;
  crossRepo: boolean;
  /** 1-based place in the run queue when queued, else 0. */
  queuePosition: number;
}) {
  const ModeIcon = task.mode === "security" ? ShieldCheckIcon : SparkleIcon;
  const modeName = task.mode === "security" ? "Security audit" : "Review";
  const stateWord =
    task.phase === "queued"
      ? queuePosition <= 1
        ? "Queued · next"
        : `Queued · #${queuePosition}`
      : task.status.trim() || "Running…";

  // The arrows land on the row itself, never on Cancel: Enter on a landed row
  // must not cancel a review. Cancel stays the row's one Tab stop.
  return (
    <div
      data-live-row={rowKey}
      data-row={rowKey}
      tabIndex={-1}
      role="group"
      aria-label={`${modeName} · ${task.title || "Pull request"}`}
      className="flex items-start gap-2 px-3 py-2 outline-none not-last:border-b focus-visible:bg-muted"
    >
      <ModeIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium" title={task.title}>
          {task.title || "Pull request"}
        </p>
        <p className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
          <span className="flex min-w-0 items-center gap-1 truncate">
            <Spinner className="size-3 shrink-0" />
            <span className="truncate">
              {modeName} · {stateWord}
              {crossRepo ? ` · ${task.target.repoName}` : ""}
            </span>
          </span>
          {task.phase === "running" && task.startedAt && (
            <ElapsedTime since={task.startedAt} className="ml-auto shrink-0" />
          )}
        </p>
      </div>
      <Button
        variant="ghost"
        size="xs"
        className="shrink-0"
        onClick={() => cancelReview(task.key)}
      >
        Cancel
      </Button>
    </div>
  );
}

/** How a finished run ended, keyed on its exit code alone. */
type RunResult = "exited" | "failed" | "stopped";

function runResult(code: number | null): RunResult {
  switch (true) {
    case code === null:
      return "stopped";
    case code === 0:
      return "exited";
    default:
      return "failed";
  }
}

/** Word + icon per result, so the state never rides on the token alone. */
const RUN_RESULT: Record<
  RunResult,
  {
    text: (code: number | null) => string;
    Icon: typeof CheckCircleIcon;
    tone: string;
  }
> = {
  exited: {
    text: () => "Exited · 0",
    Icon: CheckCircleIcon,
    tone: "text-success",
  },
  failed: {
    text: (code) => `Failed · ${code}`,
    Icon: WarningCircleIcon,
    tone: "text-destructive",
  },
  stopped: {
    text: () => "Stopped",
    Icon: WarningCircleIcon,
    tone: "text-destructive",
  },
};

/** The row's action: Stop while running, held while a stop runs, Dismiss once
 *  exited. */
type RunActionKind = "stop" | "stopping" | "dismiss";

function runActionKind(run: ActiveRun): RunActionKind {
  switch (true) {
    case run.status === "exited":
      return "dismiss";
    case run.stopping === true:
      return "stopping";
    default:
      return "stop";
  }
}

/** The row's one action button per kind; `press` is null while it is held. Its
 *  name carries the folder label, so same-named tasks in two folders differ.
 *  `menuLabel` is the row menu's item, which for the held kind is its reason. */
const RUN_ACTION: Record<
  RunActionKind,
  {
    size: "xs" | "icon-xs";
    className?: string;
    label: (name: string, where: string) => string;
    menuLabel: string;
    reason: string | null;
    content: ReactNode;
    press: ((folder: string, token: number) => void) | null;
  }
> = {
  stop: {
    size: "xs",
    label: (name, where) => `Stop “${name}” in ${where}`,
    menuLabel: TASK_STOP_LABEL.stop,
    reason: null,
    content: (
      <>
        <StopIcon data-icon="inline-start" />
        <SizedLabel label={TASK_STOP_LABEL.stop} all={TASK_STOP_LABEL} />
      </>
    ),
    press: (folder, token) => {
      useTaskRunStore.getState().stop(folder, token).catch(toastError);
    },
  },
  stopping: {
    size: "xs",
    label: (name, where) => `Stopping “${name}” in ${where}`,
    menuLabel: TASK_STOP_REASON,
    reason: TASK_STOP_REASON,
    content: (
      <>
        <StopIcon data-icon="inline-start" />
        <SizedLabel label={TASK_STOP_LABEL.stopping} all={TASK_STOP_LABEL} />
      </>
    ),
    press: null,
  },
  dismiss: {
    size: "icon-xs",
    className: "text-muted-foreground",
    label: (name, where) => `Dismiss “${name}” in ${where}`,
    menuLabel: DISMISS_ROW_LABEL,
    reason: null,
    content: <XIcon />,
    press: (folder, token) => useTaskRunStore.getState().dismiss(folder, token),
  },
};

/** A task run: running, or exited and not yet seen in its folder's Tasks tab.
 *  The action is ONE element in every state, so a run that starts stopping or
 *  exits under focus keeps it; both buttons ignore an Enter still held from a
 *  neighbour's press. */
function TaskRunRow({
  rowKey,
  run,
  label,
  onScreen,
  onOpen,
  onMenuKey,
}: {
  rowKey: string;
  run: ActiveRun;
  /** The folder's label (`taskRowLabels`): every name carries it; the meta line
   *  leaves it out while the folder is on screen. */
  label: string;
  /** The repository view shows the run's folder (`onScreenFolderKey`, the
   *  rule its exit announcement names the folder by). */
  onScreen: boolean;
  onOpen: (run: ActiveRun) => void;
  /** Opens the row's menu from the Menu key or Shift+F10; true when it did. */
  onMenuKey: (e: KeyboardEvent<HTMLButtonElement>) => boolean;
}) {
  const metaId = useId();
  const name = run.task.name;
  const running = run.status === "running";
  const result = running ? null : RUN_RESULT[runResult(run.code)];
  const action = RUN_ACTION[runActionKind(run)];

  return (
    <div data-live-row={rowKey} className="not-last:border-b">
      <div className="flex items-stretch hover:bg-muted/60">
        <button
          type="button"
          data-row={rowKey}
          aria-label={`Open “${name}” in ${label} on the Tasks tab`}
          aria-describedby={metaId}
          onClick={() => onOpen(run)}
          onKeyDown={(e) => {
            if (!onMenuKey(e)) ignoreHeldEnter(e);
          }}
          className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2 text-left outline-none focus-visible:bg-muted"
        >
          <LightningIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span
              className="block truncate text-xs font-medium"
              onMouseEnter={clipTitle(name)}
            >
              {name}
            </span>
            <span
              id={metaId}
              className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-foreground"
            >
              <span className="flex min-w-0 items-center gap-1 truncate">
                {result ? (
                  <result.Icon className={cn("size-3 shrink-0", result.tone)} />
                ) : (
                  <Spinner className="size-3 shrink-0" />
                )}
                <span className="truncate" onMouseEnter={clipTitleFromText}>
                  Task · {result ? result.text(run.code) : "Running"}
                  {onScreen ? "" : ` · ${label}`}
                </span>
              </span>
              {running && (
                <ElapsedTime
                  since={run.startedAt}
                  className="ml-auto shrink-0"
                />
              )}
            </span>
          </span>
        </button>
        {/* A sibling, never nested: the row body is itself a button. */}
        <DisabledReasonButton
          variant="ghost"
          size={action.size}
          wrapperClassName="my-1.5 mr-1 self-start"
          className={action.className}
          aria-label={action.label(name, label)}
          disabled={action.press === null}
          reason={action.reason}
          onKeyDown={ignoreHeldEnter}
          onClick={() => action.press?.(run.folder, run.token)}
        >
          {action.content}
        </DisabledReasonButton>
      </div>
    </div>
  );
}

/** A cancelled/failed automation run, kept in the dock (unlike a live row) with
 *  Re-run + Dismiss. Failed rows carry the error behind a full-text disclosure
 *  and render "Failed" in the destructive token (word + color, never color alone).
 *
 *  Re-run just fires `task.rerun()` — it does NOT remove the row here. The row is
 *  removed inside the runner only once the replacement run actually registers, so
 *  a re-run that can't start (rule disabled since, or a claim or already-covered
 *  head still held by the canceled run unwinding) leaves the row in place as a
 *  retry target and toasts why. Dismiss removes the row outright. */
function StoppedTaskRow({
  task,
  crossRepo,
  onOpenDetails,
}: {
  task: ReviewTask;
  crossRepo: boolean;
  /** Show a long error in the ErrorDialog, headed by `summary`. */
  onOpenDetails: (summary: string, detail: string) => void;
}) {
  const ModeIcon = task.mode === "security" ? ShieldCheckIcon : SparkleIcon;
  const modeName = task.mode === "security" ? "Security audit" : "Review";
  const failed = task.phase === "error";
  const title = task.title || "Pull request";
  const detailId = useId();
  const detail = failed && task.error.trim() ? task.error : undefined;
  const [expanded, setExpanded] = useState(false);
  // Static "ran for X" — only when both stamps exist and are ordered (a run
  // cancelled while queued never entered "running", so it carries no start).
  const ranFor =
    task.startedAt && task.endedAt && task.endedAt > task.startedAt
      ? formatDuration(task.endedAt - task.startedAt)
      : null;

  return (
    <div className="not-last:border-b">
      <div className="flex items-start gap-2 px-3 py-2">
        <ModeIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium" title={task.title}>
            {title}
          </p>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {modeName} ·{" "}
            {failed ? (
              <span className="text-destructive">Failed</span>
            ) : (
              "Cancelled"
            )}
            {ranFor ? ` · ran ${ranFor}` : ""}
            {crossRepo ? ` · ${task.target.repoName}` : ""}
          </p>
        </div>
        {detail && (
          <Button
            variant="ghost"
            size="icon-xs"
            className="shrink-0 self-start text-muted-foreground"
            aria-expanded={expanded}
            aria-controls={detailId}
            aria-label={`Full error — ${title}`}
            title={expanded ? "Hide full error" : "Show full error"}
            onClick={() => setExpanded((open) => !open)}
          >
            <CaretDownIcon
              className={cn(
                "transition-transform duration-200 ease-out motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
            />
          </Button>
        )}
        <Button
          variant="ghost"
          size="xs"
          className="shrink-0"
          aria-label={`Re-run ${title}`}
          // The row itself isn't focusable, so the error describes the action
          // it bears on.
          aria-describedby={detail ? detailId : undefined}
          onClick={() => task.rerun?.()}
        >
          Re-run
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="shrink-0 self-start text-muted-foreground"
          aria-label={`Dismiss "${title}"`}
          onClick={() => resetReview(task.key)}
        >
          <XIcon />
        </Button>
      </div>
      {detail && (
        // The Re-run button's aria-describedby target in both states, since
        // describedby resolves a hidden element's text.
        <pre
          id={detailId}
          hidden={!expanded}
          className="mr-3 mb-2 ml-9 max-h-40 overflow-y-auto bg-muted/50 px-2 py-1.5 font-mono text-[11px] whitespace-pre-wrap wrap-anywhere select-text motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-200 motion-safe:ease-out"
        >
          {detail}
        </pre>
      )}
      {detail && expanded && presentError(detail).long && (
        <div className="-mt-1 mb-1.5 ml-7">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => onOpenDetails(title, detail)}
          >
            Open in Details
          </Button>
        </div>
      )}
    </div>
  );
}

function NotificationRow({
  n,
  onNavigate,
  onDelete,
  onMenuKey,
  onOpenDetails,
}: {
  n: AppNotification;
  onNavigate: () => void;
  /** Keyboard delete — restores focus to a neighbour (unlike the mouse clear). */
  onDelete: () => void;
  /** Opens the row's menu from the Menu key or Shift+F10; true when it did. */
  onMenuKey: (e: KeyboardEvent<HTMLButtonElement>) => boolean;
  /** Show a long detail in the ErrorDialog. */
  onOpenDetails: (detail: string) => void;
}) {
  const Glyph = glyphFor(n);
  const detailId = useId();
  // A one-line failure's full text IS its subtitle, already in the accessible name.
  const detail = n.detail !== n.subtitle ? n.detail : undefined;
  const [expanded, setExpanded] = useState(false);

  return (
    <div data-notification-row={n.id} className="not-last:border-b">
      <div className="flex items-stretch hover:bg-muted/60">
        <button
          type="button"
          data-row={n.id}
          aria-describedby={detail ? detailId : undefined}
          onClick={onNavigate}
          onKeyDown={(e) => {
            if (onMenuKey(e)) return;
            if (e.key === "Delete" || e.key === "Backspace") {
              e.preventDefault();
              onDelete();
              return;
            }
            // Tree-row accelerators for the disclosure beside the row; the list's
            // own nav takes only ArrowUp/ArrowDown, so these are free here.
            const plain = !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
            if (
              detail &&
              plain &&
              (e.key === "ArrowRight" || e.key === "ArrowLeft")
            ) {
              e.preventDefault();
              setExpanded(e.key === "ArrowRight");
            }
          }}
          className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2 text-left outline-none focus-visible:bg-muted"
        >
          <span className="relative mt-0.5 shrink-0">
            <Glyph className={cn("size-4", TONE_CLASS[n.tone])} weight="fill" />
            {!n.read && (
              <span
                aria-hidden
                className="absolute -top-1 -left-1 size-1.5 rounded-full bg-primary ring-2 ring-popover"
              />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span
              className={cn(
                "block truncate text-xs",
                n.read ? "font-normal text-muted-foreground" : "font-medium",
              )}
              title={n.title}
            >
              {n.title}
            </span>
            {n.subtitle && (
              <span
                className="mt-0.5 block truncate text-[11px] text-muted-foreground"
                title={detail ?? n.subtitle}
              >
                {n.subtitle}
              </span>
            )}
            {/* Meta line: repo (always) · author (when known). The inbox is global,
                so the repo name orients rows from any repo; the author renders with a
                small bot-aware avatar. */}
            <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
              {/* min-w-0 defeats flex's default min-width:auto so truncate engages;
                  repoName (flex-1) shrinks first, the author name keeps a capped
                  share so both stay visible when the row is tight. `title` keeps a
                  clipped value readable on hover. */}
              <span className="min-w-0 flex-1 truncate" title={n.repoName}>
                {n.repoName}
              </span>
              {n.authorLogin && (
                <>
                  <span aria-hidden>·</span>
                  <ForgeUserAvatar
                    login={n.authorLogin}
                    avatarUrl={n.authorAvatarUrl}
                    ghHost={n.authorGhHost}
                    size="sm"
                    className="size-4"
                    decorative
                  />
                  <span
                    className="min-w-0 max-w-[45%] shrink-0 truncate"
                    title={displayLogin(n.authorLogin)}
                  >
                    {displayLogin(n.authorLogin)}
                  </span>
                </>
              )}
            </span>
          </span>
          {/* A stamp read back from notifications.json only had to be a `number`
              to hydrate, and `toISOString` throws outside Date's range — which
              here would take down the whole dock. Drop the cell, keep the row. */}
          {validEpochMs(n.ts) && (
            <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
              <RelativeTime date={new Date(n.ts).toISOString()} />
            </span>
          )}
        </button>
        {detail && (
          // A sibling, never nested: the row is itself a button.
          <Button
            variant="ghost"
            size="icon-xs"
            className="my-1.5 shrink-0 self-start text-muted-foreground"
            aria-expanded={expanded}
            aria-controls={detailId}
            aria-label={`Full text — ${n.title}`}
            title={expanded ? "Hide full text" : "Show full text"}
            onClick={() => setExpanded((open) => !open)}
          >
            <CaretDownIcon
              className={cn(
                "transition-transform duration-200 ease-out motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
            />
          </Button>
        )}
        {n.action && (
          <Button
            variant="ghost"
            size="xs"
            className="my-1.5 shrink-0 self-start"
            // Self-contained: a row is ambiguous by its action label alone.
            aria-label={`${n.action.label} — ${n.title}`}
            onClick={() => runNotificationAction(n)}
          >
            {n.action.label}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          className="mt-0 my-1.5 mr-1 shrink-0 self-start text-muted-foreground"
          aria-label={`Clear "${n.title}"`}
          onClick={() => clearNotification(n.id)}
        >
          <XIcon />
        </Button>
      </div>
      {detail && (
        // Also the row's aria-describedby target in both states, since
        // describedby resolves a hidden element's text; the subtitle's hover
        // title alone is unreachable by touch, keyboard, and assistive tech.
        <pre
          id={detailId}
          data-notification-detail
          hidden={!expanded}
          className="mr-3 mb-2 ml-9 max-h-40 overflow-y-auto bg-muted/50 px-2 py-1.5 font-mono text-[11px] whitespace-pre-wrap wrap-anywhere select-text motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-200 motion-safe:ease-out"
        >
          {detail}
        </pre>
      )}
      {detail && expanded && presentError(detail).long && (
        <div className="-mt-1 mb-1.5 ml-7">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => onOpenDetails(detail)}
          >
            Open in Details
          </Button>
        </div>
      )}
    </div>
  );
}

/** Tone → semantic token; paired with the descriptive title so state never
 *  rides on color alone (WCAG AA). */
const TONE_CLASS: Record<NotificationTone, string> = {
  success: "text-success",
  warning: "text-warning",
  danger: "text-destructive",
  info: "text-info",
  merged: "text-merged",
  neutral: "text-muted-foreground",
};

/** Glyph per event kind; kinds not listed fall back to a tone-appropriate mark
 *  (e.g. `ci-run`, whose success/failure lives in the tone). */
const KIND_GLYPH: Partial<Record<NotificationKind, typeof CheckCircleIcon>> = {
  "review-ready": SparkleIcon,
  "review-posted": SparkleIcon,
  "review-failed": SparkleIcon,
  "checks-passed": CheckCircleIcon,
  "checks-failed": XCircleIcon,
  "pr-opened": GitPullRequestIcon,
  "pr-merged": GitMergeIcon,
  "pr-closed": GitPullRequestIcon,
  "pr-create-failed": GitPullRequestIcon,
  "pr-approved": CheckCircleIcon,
  "pr-changes-requested": WarningCircleIcon,
  "pr-comment": ChatCircleIcon,
  "pr-review": ChatCircleIcon,
  "review-requested": EyeIcon,
  "agent-done": SparkleIcon,
  "research-done": MagnifyingGlassIcon,
  "plan-done": ListChecksIcon,
};

/** PR sub-tab a notification's click-through lands on, per event kind. Kinds not
 *  listed get no override (the user's current tab stands) — deliberate for the
 *  checks family, whose rollup renders in the PR header above the tab strip and
 *  is therefore already on screen from every section. A `review-failed` from an
 *  *automation* still points at Review even though the panel shows idle: those
 *  runs use a separate `auto:<n>` key namespace, but Review is where the Run
 *  button lives. `review-posted` means the automation already posted the review
 *  as a PR comment, so it lives in the Conversation timeline; `review-ready` is
 *  saved to the review panel un-posted, so Review is its landing. Read with a
 *  row's plain-string kind — a hydrated row can carry a kind from an older
 *  build, so a lookup must miss, never fail. */
const KIND_SECTION: Partial<Record<NotificationKind, PrSection>> = {
  "review-ready": "review",
  "review-posted": "conversation",
  "review-failed": "review",
  "pr-opened": "conversation",
  "pr-merged": "conversation",
  "pr-closed": "conversation",
  "pr-approved": "conversation",
  "pr-changes-requested": "conversation",
  "pr-review": "conversation",
  "pr-comment": "conversation",
  "review-requested": "conversation",
};

/** Fallback glyph for kinds `KIND_GLYPH` doesn't name — the tone is then the
 *  only signal the mark can carry. */
const TONE_ICON: Record<NotificationTone, typeof CheckCircleIcon> = {
  success: CheckCircleIcon,
  warning: WarningCircleIcon,
  danger: XCircleIcon,
  info: CheckCircleIcon,
  merged: CheckCircleIcon,
  neutral: CheckCircleIcon,
};

function glyphFor(n: AppNotification): typeof CheckCircleIcon {
  // The cast reads a maybe-unknown kind against a closed map: hydrated rows are
  // untrusted, so the lookup must be allowed to miss into the tone fallback.
  return KIND_GLYPH[n.kind as NotificationKind] ?? TONE_ICON[n.tone];
}
