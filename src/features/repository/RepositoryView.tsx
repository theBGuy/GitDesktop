import {
  CaretDownIcon,
  ChatCircleIcon,
  CircleDashedIcon,
  DotsThreeIcon,
  GitBranchIcon,
  GitCommitIcon,
  GitPullRequestIcon,
  ListChecksIcon,
  PlayIcon,
  ShieldCheckIcon,
  SidebarSimpleIcon,
  TagIcon,
} from "@phosphor-icons/react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  type KeyboardEvent,
  lazy,
  type ReactNode,
  Suspense,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import { LazyPanelFallback } from "@/components/lazy-panel-fallback";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ActionsPanel } from "@/features/actions/ActionsPanel";
import { RunDetailView } from "@/features/actions/RunDetailView";
import { RunSlots } from "@/features/actions/run-slots";
import { ciRunNoun, RUN_PANE_EMPTY } from "@/features/actions/status";
import { useRunNotifications } from "@/features/actions/useRunNotifications";
import { CodeTodoDetailView } from "@/features/code-todos/CodeTodoDetailView";
import { CodeTodosPanel } from "@/features/code-todos/CodeTodosPanel";
import { CommitBox } from "@/features/commit/CommitBox";
import { CommitDialog } from "@/features/commit/CommitDialog";
import { BranchDiffView } from "@/features/compare/BranchDiffView";
import { ComparePanel } from "@/features/compare/ComparePanel";
import { detailKeyOf } from "@/features/conversations/detail-key";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { DiffRestingFallback } from "@/features/diff/DiffRestingFallback";
import { DiscussionsPanel } from "@/features/discussions/DiscussionsPanel";
import { DiscussionView } from "@/features/discussions/DiscussionView";
import { BlameDialog } from "@/features/history/BlameDialog";
import { BlameFilePickerDialog } from "@/features/history/BlameFilePickerDialog";
import { CommitDetailView } from "@/features/history/CommitDetailView";
import { HistoryPanel, StatusLogSync } from "@/features/history/HistoryPanel";
import { IssuesPanel } from "@/features/issues/IssuesPanel";
import { JiraIssueView } from "@/features/issues/JiraIssueView";
import { LocalIssueView } from "@/features/issues/LocalIssueView";
import { RemoteIssueView } from "@/features/issues/RemoteIssueView";
import { ProjectsBoardPanel } from "@/features/projects/ProjectsBoardPanel";
import { CreateLocalPrDialog } from "@/features/pulls/CreateLocalPrDialog";
import { LocalPrView } from "@/features/pulls/LocalPrView";
import { PullRequestsPanel } from "@/features/pulls/PullRequestsPanel";
import { RemotePrView } from "@/features/pulls/RemotePrView";
import { useCleanupResolveWorktrees } from "@/features/pulls/useCleanupResolveWorktrees";
import { useWatchPrHeads } from "@/features/pulls/useWatchPrHeads";
import { RunTaskPicker } from "@/features/scripts/RunTaskPicker";
import { TaskRunConfirm } from "@/features/scripts/TaskRunConfirm";
import { TaskRunView } from "@/features/scripts/TaskRunView";
import { TasksPanel } from "@/features/scripts/TasksPanel";
import { FindingDetailView } from "@/features/security-findings/FindingDetailView";
import { FindingsPanel } from "@/features/security-findings/FindingsPanel";
import { TagDetailView } from "@/features/tags/TagDetailView";
import { TagsPanel } from "@/features/tags/TagsPanel";
import { clipTitleFromText } from "@/lib/clip-title";
import {
  forgeFeatureReady,
  useForgeSessionHealth,
  useForgeStatus,
  useRepoStatus,
} from "@/lib/git/queries";
import { savedProvider, shownProvider } from "@/lib/git/types";
import {
  bindingToAriaKeyshortcuts,
  formatBinding,
} from "@/lib/hotkeys/binding";
import { useEffectiveBindings, useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useJiraLink, useJiraPermissions } from "@/lib/jira/queries";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { PR_NOUN } from "@/lib/pulls/pr-state";
import { useLensGate, useSetRepoLens } from "@/lib/repo-lens/queries";
import { useScripts, useTaskRepoKeys } from "@/lib/scripts/queries";
import { taskInScope } from "@/lib/scripts/scope";
import {
  useAiEnabled,
  useRepoAlias,
  useSettings,
  useSettingsFieldWriter,
} from "@/lib/settings/queries";
import { useSidebarTabs } from "@/lib/settings/sidebar-tabs";
import {
  hiddenSidebarTabs,
  moreTabRows,
  type SidebarSlot,
  type SidebarTabDef,
  type SidebarTabs,
  shownSidebarTabs,
  sidebarTabDef,
} from "@/lib/sidebar-tabs";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { runForFolder, useTaskRunStore } from "@/lib/stores/taskRun";
import {
  type RepoTab,
  type SelectedFinding,
  useUiStore,
} from "@/lib/stores/ui";
import { cn } from "@/lib/utils";
import { AppCreateHotkeys } from "./AppCreateHotkeys";
import { ChangesPanel } from "./ChangesPanel";
import { InsightsPanel } from "./insights/InsightsPanel";
import { OpRecoveryBanner } from "./OpRecoveryBanner";
import { PrCreateBanner } from "./PrCreateBanner";
import { PublishPendingBanner } from "./PublishPendingBanner";
import { RepoHeader } from "./RepoHeader";
import { SIDEBAR_TAB_ICON } from "./sidebar-tab-icons";
import { TabPanel } from "./TabPanel";
import { useNavLensSync } from "./use-nav-lens-sync";
import { useRepoDeferred } from "./use-repo-deferred";
import { usePrNotifications } from "./usePrNotifications";
import { useRepoVisibilityProbe } from "./useRepoVisibilityProbe";
import { WorktreeRemovalBanner } from "./WorktreeRemovalBanner";

// Base OS window title. In a `tauri dev` session (Vite serving) it gets a
// "(Dev)" suffix so the dev instance is tellable apart in the taskbar / Alt-Tab
// from an installed release — matching the tray tooltip set in `tray.rs`.
const APP_TITLE = import.meta.env.DEV ? "GitDesktop (Dev)" : "GitDesktop";

// The vendored popup pins its width to the anchor and clips overflow-x, so a
// long rebound shortcut label would clip; size to content within the viewport.
const MORE_MENU_CLASS = "w-auto max-w-(--available-width) min-w-44";

// The Insights board pulls in Recharts; lazy-load it so that chunk stays off
// the boot path and only loads once the user first opens the Insights tab.
const InsightsBoard = lazy(() =>
  import("./insights/InsightsBoard").then((m) => ({
    default: m.InsightsBoard,
  })),
);

// The Agent surface (write-capable sessions) is a heavy, AI-only graph; lazy it
// the same way so its chunk stays off the boot path until the Agent tab is first
// opened. Gated by `aiEnabled` too — with Hide AI on, it never loads.
const SessionList = lazy(() =>
  import("@/features/sessions/SessionList").then((m) => ({
    default: m.SessionList,
  })),
);
const SessionView = lazy(() =>
  import("@/features/sessions/SessionView").then((m) => ({
    default: m.SessionView,
  })),
);

// Lazy keeps the @git-diff-view stack off the boot chunk. Its first render per
// page load suspends ~300 ms even with the module cached (react-dom throttles
// the reveal), so the Changes boundary below paints the pane's resting frame.
const DiffViewer = lazy(() =>
  import("@/features/diff/DiffViewer").then((m) => ({
    default: m.DiffViewer,
  })),
);

// Remount key per finding variant: the category number sequences overlap, so
// the type tag has to be part of the key or two same-numbered findings would
// share one mounted detail pane.
const FINDING_KEY: {
  [K in SelectedFinding["type"]]: (
    f: Extract<SelectedFinding, { type: K }>,
  ) => string;
} = {
  alert: (f) => `a${f.number}`,
  codeScanning: (f) => `c${f.number}`,
  secretScanning: (f) => `s${f.number}`,
  glFinding: (f) => `gl:${f.category}:${f.id}`,
  advisory: (f) => `g${f.ghsaId}`,
  // Both halves: an annotation uuid is unique only within its own report.
  bbFinding: (f) => `bb:${f.reportUuid}:${f.annotationUuid}`,
};

// TS reduces the indexed union of entries to an uncallable intersection, so the
// correlation the map already encodes is asserted once, here.
function findingKey(f: SelectedFinding): string {
  return (FINDING_KEY[f.type] as (finding: SelectedFinding) => string)(f);
}

const RAIL_BUTTON_CLASS =
  "relative flex h-9 w-full shrink-0 items-center justify-center outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
// Active carries a shape cue as well as the tokens — the edge bar is the
// vendored tab trigger's `after:` underline turned onto the rail's right edge.
const RAIL_ACTIVE_CLASS =
  "bg-accent text-accent-foreground after:absolute after:inset-y-0 after:right-0 after:w-0.5 after:bg-foreground";
const RAIL_IDLE_CLASS =
  "text-muted-foreground hover:bg-muted/60 hover:text-foreground";

// A running task marks the one control the Tasks tab sits behind: its own row
// trigger or rail button, else More. Both modes' strings and dots live here so
// More and the Tasks control can't drift apart.
const TASK_RUNNING_TITLE = "A task is running";
function railTitle(label: string, taskRunning: boolean): string {
  return taskRunning ? `${label} — a task is running` : label;
}
const ROW_TASK_DOT = (
  <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />
);
const RAIL_TASK_DOT = (
  <span
    className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary ring-2 ring-background"
    aria-hidden
  />
);

/** A rail roving stop: a slot of the row, or More. Keyed by slot so a slot
 *  change re-targets the focused button in place instead of stranding focus. */
type RailStop = SidebarSlot | "more";
const RAIL_STOPS: RailStop[] = [0, 1, 2, "more"];

type MoreTabRow = SidebarTabDef & { binding: string | null };

/** The More trigger's accessible name in both modes: the active overflow
 *  tab's label first (it is what the trigger shows), then what it opens. */
function moreTabsName(activeLabel: string | null): string {
  return activeLabel === null ? "More tabs" : `${activeLabel}, more tabs`;
}

/** The More menu's rows, then the way to change which tabs sit in the row. */
function MoreMenuItems({
  rows,
  repoTab,
  onSelect,
  onCustomize,
  customizeBinding,
}: {
  rows: MoreTabRow[];
  repoTab: RepoTab;
  onSelect: (tab: RepoTab) => void;
  onCustomize: () => void;
  /** The effective binding of Customize tabs (null = unbound). */
  customizeBinding: string | null;
}) {
  return (
    <>
      {rows.map(({ tab, label, binding }) => (
        <DropdownMenuItem
          key={tab}
          onClick={() => onSelect(tab)}
          aria-current={repoTab === tab ? "page" : undefined}
          aria-keyshortcuts={
            binding === null ? undefined : bindingToAriaKeyshortcuts(binding)
          }
          className={cn(repoTab === tab && "bg-accent text-accent-foreground")}
        >
          {label}
          {binding !== null && (
            <DropdownMenuShortcut aria-hidden>
              {formatBinding(binding)}
            </DropdownMenuShortcut>
          )}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onClick={onCustomize}
        aria-keyshortcuts={
          customizeBinding === null
            ? undefined
            : bindingToAriaKeyshortcuts(customizeBinding)
        }
      >
        Customize tabs…
        {customizeBinding !== null && (
          <DropdownMenuShortcut aria-hidden>
            {formatBinding(customizeBinding)}
          </DropdownMenuShortcut>
        )}
      </DropdownMenuItem>
    </>
  );
}

/**
 * The collapsed sidebar: the row's three shown tabs as icons, then the same
 * More menu. Module scope (like TabPanel) so it isn't a fresh component type
 * each render. Selection stays in settings/ui state; the rail only owns which
 * of its buttons the roving tabindex sits on.
 */
function SidebarRail({
  repoTab,
  shown,
  onChangeTab,
  onSelectMore,
  onCustomize,
  customizeBinding,
  moreTabs,
  activeMoreLabel,
  taskRunning,
  toggle,
}: {
  repoTab: RepoTab;
  shown: SidebarTabs;
  onChangeTab: (tab: RepoTab) => void;
  /** Picking a More tab also expands the sidebar — its list is the surface. */
  onSelectMore: (tab: RepoTab) => void;
  onCustomize: () => void;
  customizeBinding: string | null;
  moreTabs: MoreTabRow[];
  activeMoreLabel: string | null;
  /** A task runs in the open folder and the open tab isn't Tasks. */
  taskRunning: boolean;
  /** The expand control, pinned to the rail's head above the tabs. An action,
   *  not a tab: it stays out of the arrow-key order and is reached by Tab. */
  toggle: ReactNode;
}) {
  const shownIndex = shown.indexOf(repoTab);
  const activeStop: RailStop =
    shownIndex === -1 ? "more" : (shownIndex as SidebarSlot);
  // The roving target is the stop that last took focus (Tab, click or arrow),
  // so a row change under a focused button never moves the stop away from it;
  // before any focus it follows the active surface. More opens a menu rather
  // than switching tabs, so focus there has no selection to derive itself from.
  const [focusedStop, setFocusedStop] = useState<RailStop | null>(null);
  const currentStop = focusedStop ?? activeStop;
  const railNav = listKeyboardNav<RailStop>({
    items: RAIL_STOPS,
    activeIndex: RAIL_STOPS.indexOf(currentStop),
    onActivate: (stop) => {
      setFocusedStop(stop);
      if (stop !== "more") onChangeTab(shown[stop]);
    },
    // The helper focuses the button whose `data-rail-tab` equals this key.
    rowKey: (stop) => (stop === "more" ? "more" : shown[stop]),
    rowAttr: "data-rail-tab",
  });
  // Capture phase: the More button is a Base UI menu trigger, which opens the
  // menu on ArrowUp/ArrowDown and stops the event before it could bubble to the
  // rail. Arrows rove the rail; Enter/Space/click still open the menu.
  function onKeyDownCapture(e: KeyboardEvent) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (!(e.target instanceof HTMLElement)) return;
    // Only the tab buttons rove — the toggle shares the rail but is an action.
    if (e.target.closest("[data-rail-tab]") === null) return;
    // An open menu owns the arrows: a pointer-opened popup can leave focus on
    // the trigger, and its own list navigation must win there.
    if (e.target.closest("[data-popup-open]") !== null) return;
    e.stopPropagation();
    railNav(e);
  }

  const moreLabel = activeMoreLabel ?? "More tabs";
  const moreRunning = taskRunning && !shown.includes("tasks");

  return (
    <nav
      aria-label="Repository tabs"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      onKeyDownCapture={onKeyDownCapture}
      // Focus leaving the roving buttons (for the expand control, or the More
      // menu's portaled popup) drops the roving stop, so the next Tab in lands
      // on the active surface.
      onBlur={(e) => {
        const to = e.relatedTarget;
        if (
          !(to instanceof Element) ||
          !e.currentTarget.contains(to) ||
          to.closest("[data-rail-tab]") === null
        )
          setFocusedStop(null);
      }}
    >
      {toggle}
      {/* Separates the action from the tab icons so it doesn't read as a
          fourth tab; sitting at the head keeps it at the top in both modes. */}
      <div aria-hidden className="mx-3 my-1 h-px shrink-0 bg-border" />
      {shown.map((tab, i) => {
        const slot = i as SidebarSlot;
        const Icon = SIDEBAR_TAB_ICON[tab];
        const { rowLabel } = sidebarTabDef(tab);
        const running = taskRunning && tab === "tasks";
        return (
          <button
            key={slot}
            type="button"
            data-rail-tab={tab}
            tabIndex={slot === currentStop ? 0 : -1}
            aria-current={slot === activeStop ? "page" : undefined}
            aria-label={rowLabel}
            title={railTitle(rowLabel, running)}
            onFocus={() => setFocusedStop(slot)}
            onClick={() => {
              setFocusedStop(slot);
              onChangeTab(tab);
            }}
            className={cn(
              RAIL_BUTTON_CLASS,
              slot === activeStop ? RAIL_ACTIVE_CLASS : RAIL_IDLE_CLASS,
            )}
          >
            <Icon className="size-4" />
            {running && RAIL_TASK_DOT}
          </button>
        );
      })}
      <DropdownMenu>
        <DropdownMenuTrigger
          title={railTitle(moreLabel, moreRunning)}
          render={
            <button
              type="button"
              data-rail-tab="more"
              tabIndex={currentStop === "more" ? 0 : -1}
              aria-current={activeStop === "more" ? "page" : undefined}
              aria-label={moreTabsName(activeMoreLabel)}
              onFocus={() => setFocusedStop("more")}
              onClick={() => setFocusedStop("more")}
              className={cn(
                RAIL_BUTTON_CLASS,
                activeStop === "more" ? RAIL_ACTIVE_CLASS : RAIL_IDLE_CLASS,
              )}
            />
          }
        >
          <DotsThreeIcon className="size-4" weight="bold" />
          {moreRunning && RAIL_TASK_DOT}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="right"
          className={MORE_MENU_CLASS}
        >
          <MoreMenuItems
            rows={moreTabs}
            repoTab={repoTab}
            onSelect={onSelectMore}
            onCustomize={onCustomize}
            customizeBinding={customizeBinding}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>
  );
}

export function RepositoryView() {
  const repoPath = useUiStore((s) => s.repoPath);
  const closeRepo = useUiStore((s) => s.closeRepo);
  const repoName = useUiStore((s) => s.repoName);
  const repoTab = useUiStore((s) => s.repoTab);
  const setRepoTab = useUiStore((s) => s.setRepoTab);
  const requestCreate = useUiStore((s) => s.requestCreate);
  const selectedCommitHash = useUiStore((s) => s.selectedCommitHash);
  const compareCommitHash = useUiStore((s) => s.compareCommitHash);
  const compareBranch = useUiStore((s) => s.compareBranch);
  const selectedPr = useUiStore((s) => s.selectedPr);
  const selectedIssue = useUiStore((s) => s.selectedIssue);
  const selectedDiscussion = useUiStore((s) => s.selectedDiscussion);
  const selectedRunId = useUiStore((s) => s.selectedRunId);
  const selectedFinding = useUiStore((s) => s.selectedFinding);
  const selectedTag = useUiStore((s) => s.selectedTag);
  const selectedTodo = useUiStore((s) => s.selectedTodo);
  const localPrCreate = useUiStore((s) => s.localPrCreate);
  const closeLocalPrCreate = useUiStore((s) => s.closeLocalPrCreate);
  const openCommitDialog = useUiStore((s) => s.openCommitDialog);
  // The detail panes run off deferred selections so rapidly arrowing a list
  // (commits, PRs) only loads + renders the item landed on, not every one
  // passed. The lists' own highlights use the live values, so they stay snappy.
  // With nothing on screen yet the lag buys nothing and would paint the empty
  // state for a frame, so a null deferred value falls back to the live one; the
  // lag stays whenever a previous item is shown (reveal guards and holds read it).
  // A repo switch's first render still holds the old repo's deferred values, so
  // that render reads the live ones, which the store sets with their repo.
  const deferredCommitHash = useRepoDeferred(selectedCommitHash, repoPath);
  const deferredCompareCommitHash = useRepoDeferred(
    compareCommitHash,
    repoPath,
  );
  const deferredPr = useRepoDeferred(selectedPr, repoPath);
  const deferredIssue = useRepoDeferred(selectedIssue, repoPath);
  const deferredDiscussion = useRepoDeferred(selectedDiscussion, repoPath);
  const deferredTag = useRepoDeferred(selectedTag, repoPath);
  const deferredTodo = useRepoDeferred(selectedTodo, repoPath);
  const deferredRunId = useDeferredValue(selectedRunId);
  // A repo switch renders once with the new repo before the deferred run id
  // catches up; that render shows no run, so the old id never fetches against
  // the new repo. The live id needs no gate: the store sets it with its repo.
  const deferredRunRepo = useDeferredValue(repoPath);
  const runId =
    deferredRunId === null
      ? selectedRunId
      : deferredRunRepo === repoPath
        ? deferredRunId
        : null;
  // A return to this repository is a new visit: the run detail starts over
  // without a hold, as on a switch.
  const runVisitKey = useRepoVisitKey(repoPath ?? "");
  const status = useRepoStatus(repoPath ?? "");
  const alias = useRepoAlias(repoPath);
  // The write-capable agent is an AI feature — hide its tab when AI is hidden.
  const aiEnabled = useAiEnabled();
  const hiddenTabs = hiddenSidebarTabs(aiEnabled);
  const shownTabs = shownSidebarTabs(useSidebarTabs(), hiddenTabs);
  const branchHead = status.data?.branch;
  const currentName = branchHead?.name ?? null;
  // A detached HEAD (mid-rebase, or a raw `git checkout <sha>`) has no branch
  // name — show `detached @ <oid>` in the OS title bar so it keeps context
  // instead of collapsing to the bare repo name (mirrors BranchSwitcher's
  // label). `currentName` stays the real branch name for Compare, which is
  // correctly unavailable while detached.
  const headLabel = branchHead?.detached
    ? `detached @ ${branchHead.oid?.slice(0, 7) ?? "?"}`
    : currentName;
  const gh = useForgeStatus(repoPath ?? "");
  // Palette create actions: discussion stays a GitHub-only write; the issue /
  // PR / release creates follow their per-action forge flags (GitHub + GitLab).
  const canGh =
    Boolean(gh.data?.installed && gh.data?.authenticated && gh.data?.repo) &&
    gh.data?.provider === "github";
  const canCreateIssue = forgeFeatureReady(gh.data, "issueCreate");
  const canCreateRelease = forgeFeatureReady(gh.data, "releaseCreate");
  // Jira create is a separate axis (a linked project, not the git host); gate on
  // a link AND the project's createIssues permission. These queries dedupe with
  // IssuesPanel's identical keys, so registering the fallback here adds no fetch.
  const jiraLink = useJiraLink(repoPath ?? "");
  const jiraPerms = useJiraPermissions(repoPath ?? "", jiraLink.data);
  const canCreateJira =
    !!jiraLink.data && (jiraPerms.data?.createIssues ?? false);
  // Tab switches are transitions: a heavy first render of the target panel
  // never blocks the click, and hidden Activities pre-render at low priority.
  const [, startTabTransition] = useTransition();
  // Mount the (lazy, Recharts-heavy) Insights board only once its tab is first
  // opened, then keep it mounted — <Activity> preserves its state. This keeps
  // its chunk + heavy queries off the boot path until the user opens Insights.
  const [insightsSeen, setInsightsSeen] = useState(false);
  if (repoTab === "insights" && !insightsSeen) setInsightsSeen(true);
  // Same latch for the (lazy) Agent surface: mount it once its tab is first
  // opened, then keep it mounted so <Activity> preserves session state. Keeps
  // the agent chunk off the boot path until the user opens the Agent tab.
  const [agentSeen, setAgentSeen] = useState(false);
  if (repoTab === "agent" && !agentSeen) setAgentSeen(true);
  // Palette "Blame file…": the picker (open state) and, once a file is picked,
  // the path to blame (worktree blame — no rev). Kept here (always mounted) so
  // the palette can reach it from any tab.
  const [blamePickerOpen, setBlamePickerOpen] = useState(false);
  const [blamePath, setBlamePath] = useState<string | null>(null);
  // Palette "Run a task…": the picker's open state, kept here (always mounted) so
  // the palette can reach it from any tab. Gated on tasks being enabled + present.
  const [runTaskPickerOpen, setRunTaskPickerOpen] = useState(false);
  const scripts = useScripts();
  const { keys: taskRepoKeys, settled: taskKeysSettled } =
    useTaskRepoKeys(repoPath);
  const tasksEnabled = scripts.data?.enabled ?? false;
  // Only this repo's tasks (plus the global ones) count: the picker offers
  // exactly those, so a repo holding nothing but other repos' tasks drops the
  // palette action rather than opening an empty picker. Held until the identity
  // settles, matching the picker — an unsettled classification may only ever
  // withhold the action, never offer another repo's task as runnable.
  const hasTasks =
    taskKeysSettled &&
    (scripts.data?.tasks ?? []).some((t) => taskInScope(t, taskRepoKeys));
  // A task running in the open folder shows a dot on the control holding the
  // Tasks tab while you're on another tab; runs in other folders don't.
  const taskRunning = useTaskRunStore(
    (s) => runForFolder(s, repoPath)?.status === "running",
  );
  // Sidebar collapse: persisted, and only ever flipped by the user (the toggle,
  // the shortcut, or the palette) — the app never collapses it on their behalf.
  const settings = useSettings();
  const sidebarCollapsed = settings.data?.sidebarCollapsed ?? false;
  // The empty PR and run panes' nouns name the saved provider until the probe
  // answers.
  const shown = shownProvider(
    gh.data,
    savedProvider(settings.data?.recentRepos, repoPath ?? ""),
  );
  const prNoun = PR_NOUN[shown ?? "github"];
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const sidebarPanelsId = useId();
  const bindings = useEffectiveBindings();
  const sidebarBinding = bindings.get("toggle-sidebar") ?? null;
  // Holds the collapse value whose commit should hand focus to the toggle (null
  // = nothing pending). Each mode renders its own toggle, so the hand-off can
  // only happen once the new one exists — and it is consumed on that commit
  // rather than from a frame scheduled in the handler, because the preference
  // lives in react-query, whose notify-batched re-render can land after one.
  const refocusToggleRef = useRef<boolean | null>(null);
  // A hand-off frame is scheduled but hasn't landed. Focus sits on <body> for
  // that whole window (longer still if the window is backgrounded, where rAF is
  // suspended), so a rejection arriving inside it must read as "focus is ours".
  const handoffRef = useRef(false);

  // OS notifications for PR/check and workflow-run events while this repo is open.
  usePrNotifications(repoPath ?? "");
  useRunNotifications(repoPath ?? "");
  // Auto re-review open LOCAL PRs whose head branch gets new commits — pr-sync,
  // gated by the runner's opt-in + the heads that mode already covered. (Remote PR
  // heads come from usePrNotifications above and the background sync poller.)
  useWatchPrHeads(repoPath ?? "");
  // Reclaim any local-PR resolve worktrees leaked by a crash mid-resolve (runs
  // once per repo, after the local-PR list loads so active ones are spared).
  useCleanupResolveWorktrees(repoPath ?? "");
  // Refresh the repo's stored visibility badge on every open (fire-and-forget).
  useRepoVisibilityProbe(repoPath);

  function changeTab(tab: RepoTab) {
    startTabTransition(() => setRepoTab(tab));
  }

  // Focus sitting in the sidebar (or in flight to it, mid hand-off) is about to
  // be hidden (the panels) or unmounted (this mode's toggle, the rail), so it
  // can't be re-homed until the new mode has rendered its own toggle — arm the
  // hand-off for that commit rather than focusing a node this flip is about to
  // take away. A failed write restores synchronously, so the hand-off rides
  // the rollback's own commit too.
  const armSidebarHandoff = (collapsed: boolean) => {
    if (
      handoffRef.current ||
      sidebarRef.current?.contains(document.activeElement)
    ) {
      refocusToggleRef.current = collapsed;
    }
  };
  const writeSidebarCollapsed = useSettingsFieldWriter("sidebarCollapsed", {
    onApply: armSidebarHandoff,
    onRestore: armSidebarHandoff,
  });
  /** The one writer for the collapse preference. A second press before the
   *  re-render asks for the value the first press already patched into the
   *  cache, so the writer writes nothing (one flip, not two), yet the first
   *  press's transition is still pending, so the hand-off is armed for it.
   *  @returns whether a transition to `next` is pending: the writer wrote, or
   *  the cache already holds `next` and the rendered preference doesn't yet.
   *  Callers arming follow-up work on the transition gate on it. */
  function setSidebarCollapsed(next: boolean): boolean {
    if (writeSidebarCollapsed(next)) return true;
    const shown = settings.data?.sidebarCollapsed;
    if (shown === undefined || shown === next) return false;
    armSidebarHandoff(next);
    return true;
  }

  function toggleSidebar() {
    setSidebarCollapsed(!sidebarCollapsed);
  }

  // A More tab's own list IS the sidebar, so picking one from the collapsed
  // rail expands it — selecting into a hidden list would be a dead end. The menu
  // returns focus to the rail trigger it is about to unmount, so the toggle
  // claims it instead.
  function selectMoreFromRail(tab: RepoTab) {
    changeTab(tab);
    if (setSidebarCollapsed(false)) refocusToggleRef.current = false;
  }

  function customizeTabs() {
    openSettings("appearance", "sidebar-tabs");
  }

  // Tab switching mirrors GitHub Desktop's Ctrl+1–4 by default.
  useHotkeyAction("tab-changes", () => changeTab("changes"));
  useHotkeyAction("tab-history", () => changeTab("history"));
  useHotkeyAction("tab-compare", () => changeTab("compare"));
  useHotkeyAction("tab-pulls", () => changeTab("pulls"));
  useHotkeyAction("tab-issues", () => changeTab("issues"));
  useHotkeyAction("tab-projects", () => changeTab("projects"));
  useHotkeyAction("tab-discussions", () => changeTab("discussions"));
  useHotkeyAction("tab-actions", () => changeTab("actions"));
  useHotkeyAction("tab-findings", () => changeTab("findings"));
  useHotkeyAction("tab-tags", () => changeTab("tags"));
  useHotkeyAction("tab-insights", () => changeTab("insights"));
  useHotkeyAction("tab-code-todos", () => changeTab("code-todos"));
  useHotkeyAction("tab-tasks", () => changeTab("tasks"));
  // The Agent tab only exists when AI features are shown (palette-only binding).
  useHotkeyAction("tab-agent", () => changeTab("agent"), aiEnabled);
  useHotkeyAction("toggle-sidebar", toggleSidebar);
  useHotkeyAction("back-to-repositories", closeRepo);
  // Palette "Run a task…": open the picker from any tab (only when there are
  // tasks to run and running is enabled).
  useHotkeyAction(
    "run-task",
    () => setRunTaskPickerOpen(true),
    tasksEnabled && hasTasks,
  );

  // Create actions registered here (always mounted) so the command palette can
  // reach them from any tab: each switches to the owning tab and flags its panel
  // to open its dialog. The fallback tier lets the Issues panel's own enabled
  // entry answer on its tab, though this component registers after its panels.
  useHotkeyAction("create-local-issue", () => requestCreate("local-issue"));
  useHotkeyAction(
    "create-issue",
    () => requestCreate("issue"),
    canCreateIssue,
    { tier: "fallback" },
  );
  useHotkeyAction(
    "create-jira-issue",
    () => requestCreate("jira-issue"),
    canCreateJira,
    { tier: "fallback" },
  );
  useHotkeyAction(
    "create-discussion",
    () => requestCreate("discussion"),
    canGh,
  );
  useHotkeyAction(
    "create-release",
    () => requestCreate("release"),
    canCreateRelease,
  );
  useHotkeyAction("create-tag", () => requestCreate("tag"));
  // Palette-only "Blame file…": open the fuzzy tracked-file picker from any tab.
  useHotkeyAction("blame-file", () => setBlamePickerOpen(true));
  // Palette "Open commit dialog": enabled whenever a repo is open — the dialog
  // explains an un-committable state itself, so opening it empty still tells the
  // user where they stand.
  useHotkeyAction("open-commit-dialog", openCommitDialog);

  // Fork/upstream lens (PR + Issues surfaces). Wired ONCE here — not in the
  // panels, which can be mounted together under <Activity> (double-register).
  // Absolute set-actions (idempotent), gated on the lens applying (GitHub fork).
  const lensGate = useLensGate(repoPath ?? "");
  const setRepoLens = useSetRepoLens(repoPath ?? "");
  useNavLensSync(repoPath);
  useHotkeyAction("repo-lens-origin", () => setRepoLens("origin"), lensGate);
  useHotkeyAction(
    "repo-lens-upstream",
    () => setRepoLens("upstream"),
    lensGate,
  );

  // Palette "Reconnect forge session": github/gitlab open the reconnect dialog
  // (mode from health — a signed-out host needs a fresh login, since `gh auth
  // refresh` errors when no account exists; anything else refreshes); bitbucket
  // has no in-app flow, so it deep-links to Settings → Accounts. Gated on a
  // known provider (nothing to reconnect otherwise).
  const openReconnect = useUiStore((s) => s.openReconnect);
  const openSettings = useUiStore((s) => s.openSettings);
  const sessionHealth = useForgeSessionHealth(repoPath ?? "");
  const forgeProvider = gh.data?.provider ?? null;
  useHotkeyAction(
    "reconnect-forge-session",
    () => {
      if (forgeProvider === "github" || forgeProvider === "gitlab") {
        openReconnect({
          provider: forgeProvider,
          host:
            gh.data?.host ??
            sessionHealth.data?.host ??
            (forgeProvider === "gitlab" ? "gitlab.com" : "github.com"),
          mode:
            sessionHealth.data?.state === "notConnected" ? "login" : "refresh",
        });
      } else if (forgeProvider === "bitbucket") {
        openSettings("accounts");
      }
    },
    // Gate on health having RESOLVED for github/gitlab: the mode below is derived from
    // `sessionHealth.data`, and while it's undefined the derivation would default to
    // "refresh" — wrong for a never-signed-in host. Defaulting to "login" instead was
    // rejected because `gh auth login` re-requests the DEFAULT scope set (silently
    // narrowing extra granted scopes like `workflow`), while `refresh` preserves them —
    // so the mode decision must never be made blind. A rate limit hides it too: the
    // credential is fine, and a fresh sign-in draws on the same exhausted quota.
    // forge_status's `probeError` catches the limit health misses: GraphQL-only
    // exhaustion refuses the repo lookup while the session still reads healthy.
    // Bitbucket needs no health probe (it deep-links to Settings), so it stays enabled
    // on a known provider alone.
    forgeProvider === "bitbucket" ||
      (forgeProvider !== null &&
        sessionHealth.data !== undefined &&
        sessionHealth.data.state !== "rateLimited" &&
        gh.data?.probeError !== "rateLimited"),
  );

  // "repo • branch" in the OS title bar (and Alt-Tab) while a repo is open. No
  // cleanup here: a branch switch updates the title in one pass instead of
  // flashing through the bare base title (the cleanup used to run on every
  // dep change, racing the async setTitle).
  useEffect(() => {
    const display = alias ?? repoName;
    if (!display) return;
    const title = headLabel ? `${display} • ${headLabel}` : display;
    getCurrentWindow()
      .setTitle(`${title} — ${APP_TITLE}`)
      .catch(() => undefined);
  }, [repoName, alias, headLabel]);
  useLayoutEffect(() => {
    if (refocusToggleRef.current === null) return;
    const matched = refocusToggleRef.current === sidebarCollapsed;
    refocusToggleRef.current = null;
    if (!matched) return;
    // One frame, inside the commit that rendered the new mode's toggle: a Base
    // UI menu returns focus to its (now unmounted) trigger as it closes and
    // would otherwise win.
    handoffRef.current = true;
    requestAnimationFrame(() => {
      handoffRef.current = false;
      sidebarToggleRef.current?.focus();
    });
  }, [sidebarCollapsed]);

  // Reset to the bare title only when the repo view unmounts (repo closed).
  useEffect(() => {
    return () => {
      getCurrentWindow()
        .setTitle(APP_TITLE)
        .catch(() => undefined);
    };
  }, []);

  // The two create entries stay registered without a repository: a live entry,
  // even a disabled one, keeps its chord from the webview.
  if (!repoPath) return <AppCreateHotkeys repoPath={null} />;

  const moreTabs = moreTabRows(shownTabs, hiddenTabs, bindings);
  const activeMore = moreTabs.find((t) => t.tab === repoTab);
  const customizeBinding = bindings.get("customize-sidebar-tabs") ?? null;
  const tasksDot = taskRunning && repoTab !== "tasks";
  // Tooltip = the action with its effective shortcut appended, e.g. "Collapse
  // sidebar (Ctrl+Shift+B)"; unbound leaves the bare label. `aria-keyshortcuts`
  // carries the chord on the ARIA channel so it stays out of the button's name.
  const sidebarToggleLabel = sidebarCollapsed
    ? "Expand sidebar"
    : "Collapse sidebar";
  const sidebarToggleTitle =
    sidebarBinding === null
      ? sidebarToggleLabel
      : `${sidebarToggleLabel} (${formatBinding(sidebarBinding)})`;
  // One toggle with two homes — the tab row while expanded, the icon rail's head
  // while collapsed — and exactly one mounted at a time (each home renders under
  // the opposite condition), so both can carry the ref the focus-return effect
  // aims at.
  function sidebarToggleButton(className: string) {
    return (
      <button
        ref={sidebarToggleRef}
        type="button"
        aria-label={sidebarToggleLabel}
        aria-expanded={!sidebarCollapsed}
        aria-controls={sidebarPanelsId}
        aria-keyshortcuts={
          sidebarBinding === null
            ? undefined
            : bindingToAriaKeyshortcuts(sidebarBinding)
        }
        title={sidebarToggleTitle}
        onClick={toggleSidebar}
        className={className}
      >
        <SidebarSimpleIcon className="size-4" />
      </button>
    );
  }
  // Panel activity for the ASIDE's tabs: a collapsed sidebar draws none of them
  // (and a hidden <Activity> already holds no query observers), so the
  // polls and scans (line counts, runs, findings, the TODO git-grep) stand down
  // with the panel that would show them. The main pane keeps its own condition:
  // its detail view is what the user is looking at while the sidebar is closed.
  function sidebarTabActive(tab: RepoTab): boolean {
    return repoTab === tab && !sidebarCollapsed;
  }
  // One source for panel visibility: ChangesPanel gates its line-count poll on
  // the same flag that shows the panel, so the two can't drift apart.
  const changesActive = sidebarTabActive("changes");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <RepoHeader repoPath={repoPath} />
      <OpRecoveryBanner repoPath={repoPath} />
      <WorktreeRemovalBanner repoPath={repoPath} />
      <PublishPendingBanner repoPath={repoPath} />
      <PrCreateBanner repoPath={repoPath} />
      {/* Outside every TabPanel: a hidden tab's <Activity> pauses effects, and
          the log must follow HEAD for readers on whichever tab is shown. */}
      <StatusLogSync key={repoPath} repoPath={repoPath} />
      {/* Outside every TabPanel, so a hidden tab never drops the app-level
          create entries; their fallback tier, not this position, lets a
          panel's own enabled entry take the action. */}
      <AppCreateHotkeys repoPath={repoPath} />
      <div className="flex min-h-0 flex-1">
        {/* The sidebar shares the window's shrink with the content pane: it
            gives up width down to a 288px floor (the narrowest that still fits
            its toolbars) instead of the content pane absorbing every pixel. */}
        <aside
          data-repo-sidebar
          ref={sidebarRef}
          className={cn(
            "flex shrink-0 flex-col border-r",
            sidebarCollapsed ? "w-12" : "w-[clamp(288px,32vw,384px)]",
          )}
        >
          {sidebarCollapsed && (
            <SidebarRail
              repoTab={repoTab}
              shown={shownTabs}
              onChangeTab={changeTab}
              onSelectMore={selectMoreFromRail}
              onCustomize={customizeTabs}
              customizeBinding={customizeBinding}
              moreTabs={moreTabs}
              activeMoreLabel={activeMore?.label ?? null}
              taskRunning={tasksDot}
              toggle={sidebarToggleButton(
                cn(RAIL_BUTTON_CLASS, RAIL_IDLE_CLASS),
              )}
            />
          )}
          {/* Hidden, never unmounted: the panels keep the state their Activity
              wrappers exist to preserve (filters, selections, scroll) across a
              collapse round-trip, and `hidden` also takes them out of the tab
              order and the accessibility tree. */}
          <div
            id={sidebarPanelsId}
            className={cn(
              "flex min-h-0 flex-1 flex-col",
              sidebarCollapsed && "hidden",
            )}
          >
            <Tabs
              value={repoTab}
              onValueChange={(value) => changeTab(value as RepoTab)}
            >
              <TabsList className="w-full" data-repo-sidebar-tabs>
                {/* Keyed by slot: a slot change re-targets the trigger in
                    place, so focus on it stays put. */}
                {shownTabs.map((tab, slot) => {
                  const running = tasksDot && tab === "tasks";
                  return (
                    <TabsTrigger
                      key={slot}
                      value={tab}
                      title={running ? TASK_RUNNING_TITLE : undefined}
                      className="min-w-0 flex-1"
                    >
                      {running && ROW_TASK_DOT}
                      <span
                        className="min-w-0 truncate"
                        onMouseEnter={clipTitleFromText}
                      >
                        {sidebarTabDef(tab).rowLabel}
                      </span>
                    </TabsTrigger>
                  );
                })}
                <DropdownMenu>
                  <DropdownMenuTrigger
                    title={
                      tasksDot && !shownTabs.includes("tasks")
                        ? TASK_RUNNING_TITLE
                        : undefined
                    }
                    render={
                      <button
                        type="button"
                        aria-label={moreTabsName(activeMore?.label ?? null)}
                        className={cn(
                          "relative inline-flex h-[calc(100%-1px)] shrink-0 items-center justify-center gap-1 rounded-none border border-transparent px-2 text-xs font-medium whitespace-nowrap text-foreground/60 transition-all hover:text-foreground data-popup-open:text-foreground dark:text-muted-foreground dark:hover:text-foreground [&_svg]:size-4 [&_svg]:shrink-0",
                          activeMore &&
                            "bg-background text-foreground dark:border-input dark:bg-input/30 dark:text-foreground",
                        )}
                      />
                    }
                  >
                    {tasksDot && !shownTabs.includes("tasks") && ROW_TASK_DOT}
                    <span className="max-w-24 truncate">
                      {activeMore?.label ?? "More"}
                    </span>
                    <CaretDownIcon data-icon="inline-end" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className={MORE_MENU_CLASS}>
                    <MoreMenuItems
                      rows={moreTabs}
                      repoTab={repoTab}
                      onSelect={changeTab}
                      onCustomize={customizeTabs}
                      customizeBinding={customizeBinding}
                    />
                  </DropdownMenuContent>
                </DropdownMenu>
                {/* Rides the tab row rather than a strip of its own: the three
                    triggers are `flex-1 min-w-0` and truncate, so this and the
                    More button (both `shrink-0`) come out of label width. */}
                {!sidebarCollapsed &&
                  sidebarToggleButton(
                    "inline-flex h-[calc(100%-1px)] w-7 shrink-0 items-center justify-center rounded-none border border-transparent text-foreground/60 outline-none transition-all hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:text-muted-foreground dark:hover:text-foreground [&_svg]:shrink-0",
                  )}
              </TabsList>
            </Tabs>
            <TabPanel active={changesActive}>
              <ChangesPanel repoPath={repoPath} active={changesActive} />
              <CommitBox repoPath={repoPath} />
            </TabPanel>
            <TabPanel active={sidebarTabActive("history")}>
              <HistoryPanel repoPath={repoPath} />
            </TabPanel>
            <TabPanel active={sidebarTabActive("compare")}>
              <ComparePanel repoPath={repoPath} />
            </TabPanel>
            <TabPanel active={sidebarTabActive("pulls")}>
              <PullRequestsPanel
                repoPath={repoPath}
                detailKey={detailKeyOf(deferredPr)}
              />
            </TabPanel>
            <TabPanel active={sidebarTabActive("issues")}>
              <IssuesPanel
                repoPath={repoPath}
                detailKey={detailKeyOf(deferredIssue)}
              />
            </TabPanel>
            <TabPanel active={sidebarTabActive("projects")}>
              {/* The board fills the content pane, so this tab has no list of
                  its own here — say so rather than leaving a blank column, and
                  name the control that hands the board this width. The toggle's
                  own title string is reused, so the chord is the user's live
                  binding (and absent when they've cleared it). */}
              <p className="px-3 py-4 text-xs text-muted-foreground">
                The project board fills the pane on the right.{" "}
                <span className="font-medium">{sidebarToggleTitle}</span> hands
                it this width too.
              </p>
            </TabPanel>
            <TabPanel active={sidebarTabActive("discussions")}>
              <DiscussionsPanel repoPath={repoPath} />
            </TabPanel>
            <TabPanel active={sidebarTabActive("actions")}>
              <ActionsPanel
                repoPath={repoPath}
                active={sidebarTabActive("actions")}
              />
            </TabPanel>
            <TabPanel active={sidebarTabActive("findings")}>
              <FindingsPanel
                repoPath={repoPath}
                active={sidebarTabActive("findings")}
              />
            </TabPanel>
            <TabPanel active={sidebarTabActive("tags")}>
              <TagsPanel repoPath={repoPath} />
            </TabPanel>
            <TabPanel active={sidebarTabActive("insights")}>
              <InsightsPanel
                repoPath={repoPath}
                active={sidebarTabActive("insights")}
              />
            </TabPanel>
            <TabPanel active={sidebarTabActive("code-todos")}>
              <CodeTodosPanel
                repoPath={repoPath}
                active={sidebarTabActive("code-todos")}
              />
            </TabPanel>
            <TabPanel active={sidebarTabActive("tasks")}>
              <TasksPanel />
            </TabPanel>
            {aiEnabled && (
              <TabPanel active={sidebarTabActive("agent")}>
                {agentSeen && (
                  <Suspense
                    fallback={
                      <LazyPanelFallback
                        name="agent sessions"
                        className="min-h-0 flex-1 gap-1.5"
                        rows={[
                          "h-7 w-20",
                          "h-8 w-full",
                          "h-14 w-full",
                          "h-14 w-full",
                          "h-14 w-full",
                        ]}
                      />
                    }
                  >
                    <SessionList repoPath={repoPath} />
                  </Suspense>
                )}
              </TabPanel>
            )}
          </div>
        </aside>
        <main className="min-w-0 flex-1">
          <TabPanel active={repoTab === "changes"}>
            {/* The reveal lands ~300 ms after the fallback commits (react-dom's
                fallback throttle), so the fallback must equal DiffViewer's
                settled empty state or first open lands in two steps. */}
            <Suspense fallback={<DiffRestingFallback repoPath={repoPath} />}>
              <DiffViewer repoPath={repoPath} />
            </Suspense>
          </TabPanel>
          <TabPanel active={repoTab === "history"}>
            {deferredCommitHash ? (
              <CommitDetailView
                repoPath={repoPath}
                hash={deferredCommitHash}
                filterSurface="history"
              />
            ) : (
              <DiffPlaceholder
                icon={GitCommitIcon}
                message="Select a commit to see its changes"
              />
            )}
          </TabPanel>
          <TabPanel active={repoTab === "compare"}>
            {deferredCompareCommitHash ? (
              <CommitDetailView
                repoPath={repoPath}
                hash={deferredCompareCommitHash}
                filterSurface="compare"
              />
            ) : compareBranch &&
              currentName &&
              compareBranch !== currentName ? (
              <BranchDiffView
                repoPath={repoPath}
                base={compareBranch}
                compare={currentName}
                filterSurface="compare"
              />
            ) : (
              <DiffPlaceholder
                icon={GitBranchIcon}
                message="Pick a branch to compare against"
              />
            )}
          </TabPanel>
          <TabPanel active={repoTab === "pulls"}>
            {deferredPr?.kind === "remote" ? (
              <RemotePrView
                repoPath={repoPath}
                number={Number(deferredPr.id)}
              />
            ) : deferredPr?.kind === "local" ? (
              <LocalPrView repoPath={repoPath} id={deferredPr.id} />
            ) : (
              <DiffPlaceholder
                icon={GitPullRequestIcon}
                message={`Select a ${prNoun}`}
              />
            )}
          </TabPanel>
          <TabPanel active={repoTab === "issues"}>
            {deferredIssue?.kind === "remote" ? (
              <RemoteIssueView
                repoPath={repoPath}
                number={Number(deferredIssue.id)}
              />
            ) : deferredIssue?.kind === "local" ? (
              <LocalIssueView repoPath={repoPath} id={deferredIssue.id} />
            ) : deferredIssue?.kind === "jira" ? (
              <JiraIssueView repoPath={repoPath} issueKey={deferredIssue.id} />
            ) : (
              <DiffPlaceholder
                icon={CircleDashedIcon}
                message="Select an issue"
              />
            )}
          </TabPanel>
          {/* The board IS the surface — it needs the content pane's width for a
              row of 300px columns, so unlike the list/detail tabs it has no
              sidebar half (the aside says so). Gated on the tab being the
              visible one as a backstop for owner-wide reads (a hidden
              <Activity> panel already holds no query observers). */}
          <TabPanel active={repoTab === "projects"}>
            <ProjectsBoardPanel
              repoPath={repoPath}
              active={repoTab === "projects"}
            />
          </TabPanel>
          <TabPanel active={repoTab === "discussions"}>
            {deferredDiscussion ? (
              <DiscussionView
                repoPath={repoPath}
                number={deferredDiscussion.number}
              />
            ) : (
              <DiffPlaceholder
                icon={ChatCircleIcon}
                message="Select a discussion"
              />
            )}
          </TabPanel>
          <TabPanel active={repoTab === "actions"}>
            {runId !== null ? (
              <RunSlots
                key={runVisitKey}
                runId={runId}
                liveRunId={selectedRunId}
                visible={repoTab === "actions"}
                renderRun={(id) => (
                  <RunDetailView
                    repoPath={repoPath}
                    runId={id}
                    active={repoTab === "actions"}
                  />
                )}
              />
            ) : (
              <DiffPlaceholder
                icon={PlayIcon}
                message={RUN_PANE_EMPTY[ciRunNoun(shown)]}
              />
            )}
          </TabPanel>
          <TabPanel active={repoTab === "findings"}>
            {selectedFinding ? (
              <FindingDetailView
                key={findingKey(selectedFinding)}
                repoPath={repoPath}
                active={repoTab === "findings"}
              />
            ) : (
              <DiffPlaceholder
                icon={ShieldCheckIcon}
                message="Select a finding"
              />
            )}
          </TabPanel>
          <TabPanel active={repoTab === "tags"}>
            {deferredTag ? (
              <TagDetailView repoPath={repoPath} tag={deferredTag.tag} />
            ) : (
              <DiffPlaceholder icon={TagIcon} message="Select a tag" />
            )}
          </TabPanel>
          <TabPanel active={repoTab === "code-todos"}>
            {deferredTodo ? (
              <CodeTodoDetailView
                repoPath={repoPath}
                path={deferredTodo.path}
                line={deferredTodo.line}
                marker={deferredTodo.marker}
                text={deferredTodo.text}
              />
            ) : (
              <DiffPlaceholder icon={ListChecksIcon} message="Select a TODO" />
            )}
          </TabPanel>
          <TabPanel active={repoTab === "tasks"}>
            <TaskRunView />
          </TabPanel>
          <TabPanel active={repoTab === "insights"}>
            {insightsSeen && (
              <Suspense
                fallback={
                  <LazyPanelFallback
                    name="insights"
                    className="grid auto-rows-min grid-cols-1 gap-4 overflow-hidden p-4 xl:grid-cols-2"
                    rows={[
                      "h-6 w-24 xl:col-span-2",
                      "h-52 w-full",
                      "h-52 w-full",
                      "h-52 w-full xl:col-span-2",
                    ]}
                  />
                }
              >
                <InsightsBoard
                  repoPath={repoPath}
                  active={repoTab === "insights"}
                />
              </Suspense>
            )}
          </TabPanel>
          {aiEnabled && (
            <TabPanel active={repoTab === "agent"}>
              {agentSeen && (
                <Suspense
                  fallback={
                    <LazyPanelFallback
                      name="the agent session"
                      className="gap-3 p-3"
                      rows={["h-7 w-40", "h-24 w-full", "h-40 w-full"]}
                    />
                  }
                >
                  <SessionView repoPath={repoPath} />
                </Suspense>
              )}
            </TabPanel>
          )}
        </main>
      </div>

      {/* Palette "Blame file…": pick a tracked file, then blame its worktree
          contents (no rev — "blame this file as it is now"). */}
      <BlameFilePickerDialog
        repoPath={repoPath}
        open={blamePickerOpen}
        onOpenChange={setBlamePickerOpen}
        onPick={setBlamePath}
      />
      {blamePath && (
        <BlameDialog
          repoPath={repoPath}
          path={blamePath}
          open
          onOpenChange={(o) => {
            if (!o) setBlamePath(null);
          }}
        />
      )}
      {/* Hoisted: its success handler navigates to the Pulls tab, so a
          panel-hosted instance would conceal with the tab that launched it
          mid-close and not finish closing until that tab is next shown. One
          instance here serves every opener. */}
      <CreateLocalPrDialog
        repoPath={repoPath}
        defaultHead={localPrCreate?.defaultHead}
        defaultBase={localPrCreate?.defaultBase}
        open={localPrCreate !== null}
        onOpenChange={(o) => {
          if (!o) closeLocalPrCreate();
        }}
      />
      {/* Hoisted: the commit path that outlives the inline box. A collapsed
          sidebar hides the aside's panels, so CommitBox's <Activity> tears down
          its effects and its `commit` hotkey with them. */}
      <CommitDialog repoPath={repoPath} />
      {/* Palette "Run a task…" picker + the shared run-confirmation dialog.
          Hoisted here so both are reachable from any tab. */}
      <RunTaskPicker
        open={runTaskPickerOpen}
        onOpenChange={setRunTaskPickerOpen}
      />
      <TaskRunConfirm />
    </div>
  );
}
