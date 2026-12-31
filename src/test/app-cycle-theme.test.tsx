// App's settings palette actions: `cycle-theme` toasts only a theme it
// actually wrote, and `toggle-sidebar-tab-position` flips the saved position. Also
// that the app itself starts the agent sessions' watch, when it lets an OS
// notification click open something, the commit options' re-read when the
// window regains focus, and that the guide keeps the repository screen under it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/App";
import { watchSessions } from "@/features/agent/api";
import { useNotificationClicks } from "@/features/notifications/useNotificationClicks";
import { initAnalytics, syncAnalytics } from "@/lib/analytics";
import { dispatchAction } from "@/lib/hotkeys/handler-registry";
import { ACTIONS, resolveDefaultBinding } from "@/lib/hotkeys/registry";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  keepSettings,
  loadSettings,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { commitTheme } from "@/lib/theme";
import { DOUBTS, settingsIn } from "./fixtures/settings-doubt";

vi.mock("@/features/agent/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/agent/api")>()),
  watchSessions: vi.fn(async () => undefined),
}));
const startup = vi.hoisted(() => ({ gitFound: true, tabsLoaded: true }));
const nativeWindow = vi.hoisted(() => ({
  focusChanged: (_event: { payload: boolean }): void => undefined,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
  saveSettingsMerged: vi.fn(),
  keepSettings: vi.fn(),
}));
vi.mock("@/lib/theme", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/theme")>()),
  commitTheme: vi.fn(),
}));
vi.mock("sonner", async (importOriginal) => {
  const toast = Object.assign(vi.fn(), { success: vi.fn() });
  return {
    ...(await importOriginal<typeof import("sonner")>()),
    toast,
  };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onFocusChanged: async (listener: typeof nativeWindow.focusChanged) => {
      nativeWindow.focusChanged = listener;
      return () => undefined;
    },
  }),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useGitInstalled: () => ({
    isPending: false,
    isError: !startup.gitFound,
    isSuccess: startup.gitFound,
    refetch: vi.fn(),
  }),
  usePrefetchMyWorkSources: () => undefined,
  refreshRepoOnFocus: () => undefined,
}));
vi.mock("@/lib/repo-tabs/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/hooks")>()),
  useRepoTabsLoaded: () => startup.tabsLoaded,
}));
vi.mock("@/features/notifications/useNotificationClicks", () => ({
  useNotificationClicks: vi.fn(),
}));
vi.mock("@/lib/repo-tabs/subscribe", () => ({}));
vi.mock("@/lib/last-checkout/subscribe", () => ({}));
vi.mock("@/lib/analytics", () => ({
  initAnalytics: vi.fn(async () => undefined),
  syncAnalytics: vi.fn(async () => undefined),
  track: vi.fn(),
}));
vi.mock("@/lib/parked-writes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/parked-writes")>()),
  useQuitGuard: () => undefined,
}));
vi.mock("@/lib/automations/useBackgroundPrSync", () => ({
  useBackgroundPrSync: () => undefined,
}));
vi.mock("@/features/app-menu/useMacAppMenu", () => ({
  useMacAppMenu: () => undefined,
}));
vi.mock("@/features/welcome/useRepoDrop", () => ({
  useRepoDrop: () => undefined,
}));
vi.mock("@/features/launch/useLaunchRequests", () => ({
  useLaunchRequests: () => undefined,
}));
vi.mock("@/features/repository/useOpenRepoByPath", () => ({
  usePickAndOpenRepo: () => vi.fn(),
}));
// Every surface App renders is a stand-in; the welcome screen marks that
// startup has finished.
const { stub } = vi.hoisted(() => ({ stub: () => null }));
vi.mock("@/components/app-announcer", () => ({ AppAnnouncer: stub }));
vi.mock("@/components/confirm-dialog-host", () => ({
  ConfirmDialogHost: stub,
}));
vi.mock("@/features/accounts/ReconnectDialog", () => ({
  ReconnectDialog: stub,
}));
vi.mock("@/features/activity/ActivityDock", () => ({ ActivityStrip: stub }));
vi.mock("@/features/automations/AutomationHistoryDialog", () => ({
  AutomationHistoryDialogHost: stub,
}));
vi.mock("@/features/automations/AutomationResultDialog", () => ({
  AutomationResultDialog: stub,
}));
vi.mock("@/features/explore/ExploreScreen", () => ({ ExploreScreen: stub }));
vi.mock("@/features/help/HelpScreen", () => ({ HelpScreen: stub }));
vi.mock("@/features/mywork/MyWorkScreen", () => ({ MyWorkScreen: stub }));
vi.mock("@/features/notifications/RepoNotificationsDialog", () => ({
  RepoNotificationsDialogHost: stub,
}));
vi.mock("@/features/repo-tabs/HiddenTabWatchers", () => ({
  HiddenTabWatchers: stub,
}));
vi.mock("@/features/repo-tabs/RepoTabActions", () => ({
  RepoTabActions: stub,
}));
vi.mock("@/features/repo-tabs/RepoTabStrip", () => ({ RepoTabStrip: stub }));
vi.mock("@/features/repository/OpenRepoLensKeeper", () => ({
  OpenRepoLensKeeper: stub,
}));
vi.mock("@/features/repository/RepositoryWatchers", () => ({
  RepositoryWatchers: stub,
}));
vi.mock("@/features/repository/RepositoryView", () => ({
  RepositoryView: () => <textarea aria-label="Comment" />,
}));
vi.mock("@/features/settings/SettingsScreen", () => ({
  SettingsScreen: stub,
}));
vi.mock("@/features/shortcuts/CommandPalette", () => ({
  CommandPalette: stub,
}));
vi.mock("@/features/shortcuts/ShortcutsDialog", () => ({
  ShortcutsDialog: stub,
}));
vi.mock("@/features/updates/UpdateChecker", () => ({ UpdateChecker: stub }));
vi.mock("@/features/updates/WhatsNew", () => ({ WhatsNew: stub }));
vi.mock("@/features/welcome/CloneRepoDialog", () => ({
  CloneRepoDialog: stub,
}));
vi.mock("@/features/welcome/CreateRepoDialog", () => ({
  CreateRepoDialog: stub,
}));
vi.mock("@/features/welcome/GitMissingScreen", () => ({
  GitMissingScreen: stub,
}));
vi.mock("@/features/welcome/WelcomeScreen", () => ({
  WelcomeScreen: () => <div data-testid="welcome" />,
}));

let stored: AppSettings;
let client: QueryClient;

beforeEach(() => {
  stored = {
    ...structuredClone(DEFAULT_SETTINGS),
    seenAnalyticsNotice: true,
  };
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...structuredClone(patch) };
    return structuredClone(stored);
  });
  vi.mocked(toast).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(commitTheme).mockClear();
  vi.mocked(useNotificationClicks).mockClear();
  useUiStore.setState(useUiStore.getInitialState(), true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  cleanup();
  client.clear();
});

function mountApp() {
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

/** Startup doesn't wait on settings, so a press waits for the read itself. */
async function mountLoaded() {
  mountApp();
  await screen.findByTestId("welcome");
  await waitFor(() =>
    expect(client.getQueryState(settingsKeys.settings)?.status).toBe("success"),
  );
}

it("starts the watch of the agent sessions, with no tab open", async () => {
  await mountLoaded();
  await waitFor(() => expect(watchSessions).toHaveBeenCalledOnce());
});

it("F1 in a comment opens the guide and keeps what was typed for the way back", async () => {
  await mountLoaded();
  act(() => useUiStore.setState({ view: "repo", repoPath: "/r" }));
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Comment"), "half a thought");
  await user.keyboard("{F1}");
  expect(useUiStore.getState().view).toBe("help");
  expect(screen.getByLabelText("Comment")).not.toBeVisible();
  act(() => useUiStore.getState().closeHelp());
  await waitFor(() => expect(screen.getByLabelText("Comment")).toBeVisible());
  expect(screen.getByLabelText("Comment")).toHaveValue("half a thought");
});

describe("OS notification clicks", () => {
  afterEach(() => {
    startup.gitFound = true;
    startup.tabsLoaded = true;
  });

  it.each(["gitFound", "tabsLoaded"] as const)(
    "open nothing while %s is false",
    (half) => {
      startup[half] = false;
      mountApp();
      expect(vi.mocked(useNotificationClicks).mock.lastCall).toEqual([
        { ready: false },
      ]);
    },
  );

  it("open once App has a screen to land on", async () => {
    mountApp();
    await screen.findByTestId("welcome");
    expect(vi.mocked(useNotificationClicks).mock.lastCall).toEqual([
      { ready: true },
    ]);
  });
});

it("marks the commit options for a re-read when the window regains focus, not when it loses it", async () => {
  await mountLoaded();
  const key = ["commit-options", "C:/repos/demo/.git"];
  client.setQueryData(key, { signoff: false, pushAfterCommit: false });
  act(() => nativeWindow.focusChanged({ payload: false }));
  expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  act(() => nativeWindow.focusChanged({ payload: true }));
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
});

describe("cycle-theme", () => {
  it("toasts the theme it wrote", async () => {
    await mountLoaded();
    act(() => {
      dispatchAction("cycle-theme");
    });
    await waitFor(() => expect(stored.theme).toBe("light"));
    expect(vi.mocked(toast.success).mock.calls).toEqual([["Theme: Light"]]);
    expect(vi.mocked(commitTheme).mock.lastCall).toEqual(["light"]);
  });

  it("toasts nothing for a press that wrote nothing", async () => {
    await mountLoaded();
    // The second press reads the same render, so it asks for the theme the
    // first press already wrote: the writer declines it.
    act(() => {
      dispatchAction("cycle-theme");
      dispatchAction("cycle-theme");
    });
    await waitFor(() => expect(stored.theme).toBe("light"));
    expect(vi.mocked(saveSettingsPatch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.success).mock.calls).toEqual([["Theme: Light"]]);
  });

  it("toasts nothing while settings are still loading", async () => {
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise<AppSettings>(() => undefined),
    );
    mountApp();
    await screen.findByTestId("welcome");
    act(() => {
      dispatchAction("cycle-theme");
    });
    expect(vi.mocked(saveSettingsPatch)).not.toHaveBeenCalled();
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();
  });
});

describe("toggle-sidebar-tab-position", () => {
  it("flips the saved position and writes only that field", async () => {
    await mountLoaded();
    act(() => {
      dispatchAction("toggle-sidebar-tab-position");
    });
    await waitFor(() => expect(stored.sidebarTabPosition).toBe("side"));
    expect(vi.mocked(saveSettingsPatch).mock.calls).toEqual([
      [{ sidebarTabPosition: "side" }],
    ]);
    act(() => {
      dispatchAction("toggle-sidebar-tab-position");
    });
    await waitFor(() => expect(stored.sidebarTabPosition).toBe("top"));
    expect(vi.mocked(saveSettingsPatch).mock.lastCall).toEqual([
      { sidebarTabPosition: "top" },
    ]);
  });

  it("writes nothing while settings are still loading", async () => {
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise<AppSettings>(() => undefined),
    );
    mountApp();
    await screen.findByTestId("welcome");
    let ran = false;
    act(() => {
      ran = dispatchAction("toggle-sidebar-tab-position");
    });
    expect(ran).toBe(true);
    // A write would reach the save only after the mutation's awaited onMutate.
    await act(async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    });
    expect(client.isMutating()).toBe(0);
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(vi.mocked(saveSettingsPatch)).not.toHaveBeenCalled();
  });

  it("ships unbound on every platform: a palette-only action", () => {
    const action = ACTIONS.find((a) => a.id === "toggle-sidebar-tab-position");
    if (action === undefined) throw new Error("no position action");
    for (const mac of [true, false])
      expect(resolveDefaultBinding(action, mac), `mac=${mac}`).toBeNull();
  });
});

describe("usage data", () => {
  const ON = { analyticsEnabled: true, recordReplay: true };
  const seen = { ...ON, seenAnalyticsNotice: true };
  /** Each call in its order: the settings each one started or synced with. */
  const calls = () =>
    [
      ...vi.mocked(initAnalytics).mock.calls.map((args, i) => ({
        at: vi.mocked(initAnalytics).mock.invocationCallOrder[i],
        call: ["init", ...args],
      })),
      ...vi.mocked(syncAnalytics).mock.calls.map((args, i) => ({
        at: vi.mocked(syncAnalytics).mock.invocationCallOrder[i],
        call: ["sync", ...args],
      })),
    ]
      .sort((a, b) => a.at - b.at)
      .map(({ call }) => call);
  const notices = () =>
    vi
      .mocked(toast)
      .mock.calls.filter(
        ([title]) => title === "GitDesktop sends anonymous usage data",
      );
  const answer = (settings: AppSettings) =>
    act(async () => {
      vi.mocked(loadSettings).mockImplementation(async () => settings);
      await client.refetchQueries({ queryKey: settingsKeys.settings });
      // react-query tells its observers in a later task.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  beforeEach(() => {
    vi.mocked(initAnalytics).mockClear();
    vi.mocked(syncAnalytics).mockClear();
    vi.mocked(keepSettings).mockReset();
    vi.mocked(saveSettingsMerged).mockReset();
  });

  it("starts once with the user's settings", async () => {
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(null, seen));
    await mountLoaded();
    expect(calls()).toEqual([["init", true, true]]);
  });

  it.each(DOUBTS)("waits for the end of a doubt: %s", async (doubt) => {
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt, seen));
    await mountLoaded();
    expect(calls()).toEqual([["sync", false, false]]);
    await answer(settingsIn(null, seen));
    expect(calls()).toEqual([
      ["sync", false, false],
      ["sync", true, true],
    ]);
  });

  it.each(DOUBTS)("stops for a doubt that begins later: %s", async (doubt) => {
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(null, seen));
    await mountLoaded();
    await answer(settingsIn(doubt, seen));
    await answer(settingsIn(null, { ...seen, recordReplay: false }));
    expect(calls()).toEqual([
      ["init", true, true],
      ["sync", false, false],
      ["sync", true, false],
    ]);
  });

  it.each(DOUBTS)("is told about once a doubt has ended: %s", async (doubt) => {
    const unseen = { ...ON, seenAnalyticsNotice: false };
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt, unseen));
    await mountLoaded();
    expect(notices()).toEqual([]);
    await answer(settingsIn(null, unseen));
    expect(notices()).toHaveLength(1);
    await answer(settingsIn(null, { ...unseen, zoom: 1.5 }));
    expect(notices()).toHaveLength(1);
  });

  it("is noted as told without marking the settings as checked", async () => {
    const unseen = { ...ON, seenAnalyticsNotice: false };
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(null, unseen));
    await mountLoaded();
    const [[, notice]] = notices();
    // The doubt begins while the notice is up.
    await answer(settingsIn("unchecked", unseen));
    vi.mocked(saveSettingsMerged).mockResolvedValue(
      settingsIn("unchecked", seen),
    );
    await act(async () => notice?.onAutoClose?.({} as never));
    expect(saveSettingsMerged).toHaveBeenCalledOnce();
    expect(keepSettings).not.toHaveBeenCalled();
  });
});
