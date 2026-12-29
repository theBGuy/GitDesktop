import { useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AppAnnouncer } from "@/components/app-announcer";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { Spinner } from "@/components/ui/spinner";
import { ReconnectDialog } from "@/features/accounts/ReconnectDialog";
import { ActivityStrip } from "@/features/activity/ActivityDock";
import { useAgentWatch } from "@/features/agent/store/app-watch";
import { useMacAppMenu } from "@/features/app-menu/useMacAppMenu";
import { AutomationHistoryDialogHost } from "@/features/automations/AutomationHistoryDialog";
import { AutomationResultDialog } from "@/features/automations/AutomationResultDialog";
import { ExploreScreen } from "@/features/explore/ExploreScreen";
import { HelpScreen } from "@/features/help/HelpScreen";
import { LinkBranchQuestion } from "@/features/launch/LinkBranchQuestion";
import { useLaunchRequests } from "@/features/launch/useLaunchRequests";
import { MyWorkScreen } from "@/features/mywork/MyWorkScreen";
import { RepoNotificationsDialogHost } from "@/features/notifications/RepoNotificationsDialog";
import { useNotificationClicks } from "@/features/notifications/useNotificationClicks";
import { HiddenTabWatchers } from "@/features/repo-tabs/HiddenTabWatchers";
import { RepoTabActions } from "@/features/repo-tabs/RepoTabActions";
import { RepoTabStrip } from "@/features/repo-tabs/RepoTabStrip";
import { InitFolderDialog } from "@/features/repository/InitFolderDialog";
import { OpenRepoLensKeeper } from "@/features/repository/OpenRepoLensKeeper";
import { RepositoryView } from "@/features/repository/RepositoryView";
import { usePickAndOpenRepo } from "@/features/repository/useOpenRepoByPath";
import { FOLDER_MENU_STATUS_KEY } from "@/features/settings/FolderMenuRow";
import { GITHUB_LINKS_STATUS_KEY } from "@/features/settings/GitHubLinksRow";
import { SettingsResetNotice } from "@/features/settings/SettingsResetNotice";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import {
  CommandPalette,
  type PaletteOpener,
  readPaletteOpener,
} from "@/features/shortcuts/CommandPalette";
import { ShortcutsDialog } from "@/features/shortcuts/ShortcutsDialog";
import { UpdateChecker } from "@/features/updates/UpdateChecker";
import { WhatsNew } from "@/features/updates/WhatsNew";
import {
  type ClonePrefill,
  CloneRepoDialog,
} from "@/features/welcome/CloneRepoDialog";
import { CreateRepoDialog } from "@/features/welcome/CreateRepoDialog";
import { GitMissingScreen } from "@/features/welcome/GitMissingScreen";
import { useRepoDrop } from "@/features/welcome/useRepoDrop";
import { WelcomeScreen } from "@/features/welcome/WelcomeScreen";
import { initAnalytics, syncAnalytics, track } from "@/lib/analytics";
import { useBackgroundPrSync } from "@/lib/automations/useBackgroundPrSync";
import { refreshCommitOptionsOnFocus } from "@/lib/commit-options/queries";
import { useFocusRescue } from "@/lib/focus-rescue";
import {
  refreshRepoOnFocus,
  useGitInstalled,
  usePrefetchMyWorkSources,
} from "@/lib/git/queries";
import { useHotkeyAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { useNavHistoryActions } from "@/lib/hotkeys/nav-history-actions";
import { isActionHere } from "@/lib/hotkeys/registry";
import { useSideButtonNavigation } from "@/lib/hotkeys/side-buttons";
import "@/lib/last-checkout/subscribe";
import "@/lib/repo-tabs/subscribe";
import { MCP_WRITABLE_STORES } from "@/lib/mcp-writable-stores";
import {
  notificationsDraftOutOfSync,
  useNotificationsDraft,
  useRepoNotificationsDialog,
} from "@/lib/notifications/matrix";
import { useQuitGuard } from "@/lib/parked-writes";
import { useRepoTabsLoaded } from "@/lib/repo-tabs/hooks";
import {
  useApplyTheme,
  useSaveSettings,
  useSettings,
  useThemeFollowsSettings,
} from "@/lib/settings/queries";
import {
  useSidebarTabs,
  useToggleSidebarTabPosition,
} from "@/lib/settings/sidebar-tabs";
import { settingsDoubt } from "@/lib/settings/trust";
import { hiddenSidebarTabs } from "@/lib/sidebar-tabs";
import { useUiStore } from "@/lib/stores/ui";
import { COLD_INSTANCE_ID, COLD_START } from "@/lib/test-mode";
import { nextTheme, THEME_LABELS } from "@/lib/theme";
import { toastError } from "@/lib/toast";
import { useLatestRef } from "@/lib/use-latest-ref";

function App() {
  const view = useUiStore((s) => s.view);
  const openSettings = useUiStore((s) => s.openSettings);
  const openMcpBrowse = useUiStore((s) => s.openMcpBrowse);
  const openHelp = useUiStore((s) => s.openHelp);
  const openExplore = useUiStore((s) => s.openExplore);
  const openMyWork = useUiStore((s) => s.openMyWork);
  const toggleActivity = useUiStore((s) => s.toggleActivity);
  const repoPath = useUiStore((s) => s.repoPath);
  const openRepoNotifications = useRepoNotificationsDialog((s) => s.open);
  const publishedNotificationsDraft = useNotificationsDraft((s) => s.signature);
  const clearNotificationsDraft = useNotificationsDraft((s) => s.clear);
  const gitInstalled = useGitInstalled();
  const queryClient = useQueryClient();
  const settings = useSettings();
  const saveSettings = useSaveSettings();
  const applyTheme = useApplyTheme();
  // Every window renders App, so each one applies the theme its cache holds.
  useThemeFollowsSettings();
  // Every window: focus a detail view's control took with it lands on the view.
  useFocusRescue();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteOpenerRef = useRef<PaletteOpener | null>(null);
  const pickAndOpen = usePickAndOpenRepo();
  // Null while closed. A launch's opening carries its prefill and the epoch it
  // opened at; one made by hand carries neither.
  const [clone, setClone] = useState<{
    prefill: ClonePrefill | null;
    keptAtEpoch: number | null;
  } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  // SettingsScreen publishes its notifications draft while it is up, and the
  // verdict is screen-scoped: App owns the screen's lifetime, so leaving
  // Settings retires it here.
  useEffect(() => {
    if (view !== "settings") clearNotificationsDraft();
  }, [view, clearNotificationsDraft]);
  const notificationsDraftHeld = notificationsDraftOutOfSync(
    publishedNotificationsDraft,
    settings.data?.notifications,
  );

  // The dialogs live above the view switch, so navigation doesn't unmount them
  // (e.g. the clone dialog's "Open Settings → Accounts") — close them when the
  // screen changes, or the new screen mounts behind a still-open modal. A
  // navigator bumps the epoch at its request and applies its view later, so an
  // unmoved epoch means this change was asked for before the dialog opened.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `view` is an intentional close trigger, not read directly
  useEffect(() => {
    const epoch = useUiStore.getState().interactionEpoch;
    setClone((c) => (c?.keptAtEpoch === epoch ? c : null));
    setCreateOpen(false);
  }, [view]);

  // Show a one-time passive notice on first launch, letting users opt out.
  const noticeShown = useRef(false);
  // The notice lingers ~10s; read the LATEST settings at click/dismiss time (not
  // the value frozen when it was shown) so a setting changed in the meantime
  // isn't clobbered when we persist `seenAnalyticsNotice`.
  const settingsRef = useLatestRef(settings.data);
  useEffect(() => {
    if (
      !settings.data ||
      settingsDoubt(settings.data) ||
      noticeShown.current ||
      settings.data.seenAnalyticsNotice ||
      COLD_START
    )
      return;
    noticeShown.current = true;
    const persist = (extra?: { analyticsEnabled: false }) => {
      const latest = settingsRef.current;
      if (latest)
        void saveSettings
          .mutateAsync({
            ...latest,
            ...extra,
            seenAnalyticsNotice: true,
          })
          .catch(toastError);
    };
    toast("GitDesktop sends anonymous usage data", {
      description:
        "No code, paths, or secrets — and no session recordings unless you opt in. Manage in Settings → General.",
      duration: 10000,
      action: {
        label: "Turn off",
        onClick: () => persist({ analyticsEnabled: false }),
      },
      onDismiss: () => persist(),
      onAutoClose: () => persist(),
    });
  }, [settings.data, saveSettings]);

  // Reconcile analytics (events) + replay (opt-in) with the settings. The first run
  // starts it too: main.tsx leaves it off when its own read was in doubt, and starts at
  // the same time share one. In doubt it stays off, or goes off, until the doubt ends.
  const analyticsSynced = useRef(false);
  useEffect(() => {
    if (!settings.data) return;
    const { analyticsEnabled, recordReplay } = settings.data;
    const isFirst = !analyticsSynced.current;
    analyticsSynced.current = true;
    const synced = settingsDoubt(settings.data)
      ? syncAnalytics(false, false)
      : (isFirst ? initAnalytics : syncAnalytics)(
          analyticsEnabled,
          recordReplay,
        );
    synced.catch(() => {
      // Best-effort — analytics failures never surface to the user.
    });
  }, [settings.data]);

  // Track screen changes.
  useEffect(() => {
    track({ name: "screen_viewed", properties: { screen: view } });
  }, [view]);

  // The backend owns the window-close behavior, so mirror the preference to it.
  const closeToTray = settings.data?.closeToTray;
  useEffect(() => {
    if (closeToTray === undefined) return;
    invoke("set_close_to_tray", { enabled: closeToTray }).catch(
      () => undefined,
    );
  }, [closeToTray]);
  // The backend owns the quit decision too, which needs to know about parked
  // writes.
  useQuitGuard();

  // Drop a repo folder anywhere on the window to open it.
  useRepoDrop();

  // Keep pr-sync (auto re-review) automations firing for recent repos that
  // AREN'T the one currently open — the active repo's own poller covers it, but
  // this catches pushes to repos you've switched away from. Always mounted (any
  // view, welcome included); no-op unless a recent repo carries a pr-sync rule.
  useBackgroundPrSync();

  // Agent sessions tell the tab badge about themselves before their tab was ever opened.
  useAgentWatch();

  // Warm the work inbox's sources probe here rather than on its first render:
  // it reads two CLI configs plus the keyring over IPC, and paying for that at
  // app open keeps it off the critical path of the welcome → My work jump.
  usePrefetchMyWorkSources();

  // The app-wide hotkey dispatcher plus the always-available actions.
  useHotkeysListener();
  useNavHistoryActions();
  useSideButtonNavigation();
  // The same read as RepositoryView's gate on the Agent panel; empty while
  // settings load, when that panel renders too.
  const hideAi = settings.data?.hideAi;
  // Ahead of the hidden-tabs push, so a hide that moves the user reads the saved row.
  const sidebarTabs = useSidebarTabs();
  const toggleSidebarTabPosition = useToggleSidebarTabPosition();
  useEffect(() => {
    useUiStore.getState().setSidebarTabs(sidebarTabs);
  }, [sidebarTabs]);
  useEffect(() => {
    // The row's own hidden set, one stable array per state.
    useUiStore.getState().setNavHiddenTabs(hiddenSidebarTabs(!hideAi));
  }, [hideAi]);
  // The macOS menu bar routes into the same action dispatch; inert elsewhere.
  useMacAppMenu();
  // Settings… is exposed in the macOS menu bar, which stays clickable on the
  // git-missing screen — without the gate it would flip the view to a Settings
  // screen that never renders, surfacing only after Retry.
  useHotkeyAction("open-settings", openSettings, gitInstalled.isSuccess);
  // App owns the three repo actions outright: they must work on every screen
  // (Settings/Help/Explore mount neither the welcome list nor the repo
  // switcher), and duplicate registrations would shadow by mount order.
  // Disabled until git resolves — the dialogs render below the early returns,
  // so a click before then would stash a stale `open` that pops later. Under an
  // open dialog every non-control route (keys, palette, native menu) is inert
  // through dispatchShortcut, so none of these can stack a second.
  useHotkeyAction("add-local-repository", pickAndOpen, gitInstalled.isSuccess);
  useHotkeyAction(
    "clone-repository",
    () => setClone({ prefill: null, keptAtEpoch: null }),
    gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "new-repository",
    () => setCreateOpen(true),
    gitInstalled.isSuccess,
  );
  // Palette-only deep link; hidden alongside the panel when AI features are off.
  useHotkeyAction(
    "open-mcp-servers-settings",
    () => openSettings("mcp-servers"),
    !settings.data?.hideAi && gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "browse-mcp-registry",
    openMcpBrowse,
    !settings.data?.hideAi && gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "open-notifications-settings",
    () => openSettings("notifications"),
    gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "customize-sidebar-tabs",
    () => openSettings("appearance", "sidebar-tabs"),
    gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "set-up-terminal-command",
    () => openSettings("terminal", "terminal-command"),
    gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "set-up-folder-menus",
    () => openSettings("general", "folder-menus"),
    isActionHere("set-up-folder-menus") && gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "set-up-github-links",
    () => openSettings("general", "github-links"),
    gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "toggle-sidebar-tab-position",
    () => {
      toggleSidebarTabPosition();
    },
    gitInstalled.isSuccess,
  );
  // The palette closes before it dispatches, so both the repo and the settings
  // draft are re-read at fire time rather than captured — the dialog's
  // mint-on-match baseline is the SAVED matrix, so it must not open over a
  // settings form still holding notification edits.
  useHotkeyAction(
    "open-repo-notification-settings",
    () => {
      const path = useUiStore.getState().repoPath;
      if (!path) return;
      if (
        notificationsDraftOutOfSync(
          useNotificationsDraft.getState().signature,
          settings.data?.notifications,
        )
      )
        return;
      openRepoNotifications(path);
    },
    Boolean(repoPath) && !notificationsDraftHeld,
  );
  // These surfaces render below the git-pending and git-missing early returns,
  // so each waits for git: a press on those screens would stash state that
  // pops after Retry.
  useHotkeyAction("show-help", openHelp, gitInstalled.isSuccess);
  useHotkeyAction("open-explore", openExplore, gitInstalled.isSuccess);
  useHotkeyAction("open-my-work", openMyWork, gitInstalled.isSuccess);
  useHotkeyAction(
    "toggle-notifications",
    toggleActivity,
    gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "show-shortcuts",
    () => setShortcutsOpen(true),
    gitInstalled.isSuccess,
  );
  useHotkeyAction(
    "command-palette",
    () => {
      // Read before the palette's input takes focus; a pick or a close other
      // than an outside press returns focus here.
      paletteOpenerRef.current = readPaletteOpener();
      setPaletteOpen(true);
    },
    gitInstalled.isSuccess,
  );
  useHotkeyAction("cycle-theme", () => {
    const current = settingsRef.current;
    if (!current) return;
    // Step System → Light → Dark → Slate. Shares useApplyTheme with the
    // Appearance picker so both paths apply optimistically + persist identically.
    const next = nextTheme(current.theme);
    // No write (settings unloaded, or already that theme), no toast, so the
    // toast always names the theme just applied.
    if (applyTheme(next)) toast.success(`Theme: ${THEME_LABELS[next]}`);
  });

  // The webview stays "visible" when the window loses focus, so TanStack's
  // own focus refetch never fires in Tauri; bridge the native focus event. The
  // helper refetches only active repo queries that are stale or errored.
  useEffect(() => {
    const unlisten = getCurrentWindow().onFocusChanged(
      ({ payload: focused }) => {
        if (focused) {
          refreshRepoOnFocus(queryClient);
          refreshCommitOptionsOnFocus(queryClient);
          // The MCP server (with --allow-write) can mutate these store files on
          // disk while we're unfocused; reload each from disk BEFORE invalidating
          // so the refetch sees the external writes. Each store is independent.
          for (const { reload, queryKey } of MCP_WRITABLE_STORES) {
            reload()
              .then(() => queryClient.invalidateQueries({ queryKey }))
              .catch(() => {
                // Best-effort: a failed reload just leaves the last known state.
              });
          }
          // While the user is away, another app or Windows Settings can move the links,
          // and another program can remove the folder menus' entry. With the rows closed
          // this only marks their answers stale.
          void queryClient.invalidateQueries({
            queryKey: GITHUB_LINKS_STATUS_KEY,
          });
          void queryClient.invalidateQueries({
            queryKey: FOLDER_MENU_STATUS_KEY,
          });
        }
      },
    );
    return () => {
      unlisten.then((f) => f());
    };
  }, [queryClient]);

  // The tab load holds the startup spinner for at most a second, so the first
  // frame usually has its tab row or none; a slower load adds the row late.
  const tabsLoaded = useRepoTabsLoaded();
  useNotificationClicks({ ready: gitInstalled.isSuccess && tabsLoaded });

  // The screens and dialogs a request lands on render below the early returns.
  // A failed settings read counts as settled: a link's landing reads the repository
  // list itself, and offers a clone when it can't.
  useLaunchRequests({
    ready: gitInstalled.isSuccess && tabsLoaded && !settings.isPending,
    onClone: (prefill) =>
      setClone({
        prefill,
        keptAtEpoch: useUiStore.getState().interactionEpoch,
      }),
  });

  if (gitInstalled.isPending || !tabsLoaded) {
    return (
      <div className="flex h-screen items-center justify-center">
        <Spinner className="size-6" />
      </div>
    );
  }
  if (gitInstalled.isError) {
    return <GitMissingScreen onRetry={() => gitInstalled.refetch()} />;
  }

  return (
    <>
      {/* `overflow-clip`, not hidden: a leaking panel never grows a window
          scrollbar, and the root never becomes a scroll container that a focus
          or scrollIntoView could shift with no scrollbar to undo it. The root
          is the containing block of absolutely positioned descendants that
          have no positioned ancestor (`sr-only` copies), so its clip
          contains them. */}
      <div className="relative flex h-screen flex-col overflow-clip">
        <RepoTabStrip />
        {view === "welcome" && <WelcomeScreen />}
        {view === "repo" && <RepositoryView />}
        {view === "settings" && <SettingsScreen />}
        {view === "help" && <HelpScreen />}
        {view === "explore" && <ExploreScreen />}
        {view === "mywork" && <MyWorkScreen />}
        {/* A thin activity strip for the headerless screens (the repo view uses
            its in-header dock instead); only present while a review runs. */}
        <ActivityStrip />
      </div>
      <AutomationResultDialog />
      <AutomationHistoryDialogHost />
      <RepoNotificationsDialogHost />
      <CloneRepoDialog
        open={clone !== null}
        onOpenChange={(open) => {
          if (!open) setClone(null);
        }}
        prefill={clone?.prefill ?? null}
      />
      <LinkBranchQuestion />
      <CreateRepoDialog open={createOpen} onOpenChange={setCreateOpen} />
      <ConfirmDialogHost />
      <AppAnnouncer />
      <InitFolderDialog />
      <OpenRepoLensKeeper />
      <RepoTabActions />
      <HiddenTabWatchers />
      <ReconnectDialog />
      <UpdateChecker />
      <WhatsNew />
      <SettingsResetNotice />
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        openerRef={paletteOpenerRef}
      />
      {COLD_START && (
        <div className="pointer-events-none fixed right-2 bottom-2 z-50 flex items-center gap-1.5 border border-warning/40 bg-warning/10 px-2 py-1 text-[11px] font-medium text-warning">
          <span className="size-1.5 rounded-full bg-warning" />
          Cold-start test mode
          {COLD_INSTANCE_ID ? ` · ${COLD_INSTANCE_ID}` : ""}
        </div>
      )}
    </>
  );
}

export default App;
