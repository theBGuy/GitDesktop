// Two instances over one settings.json. This one started on a file whose settings were lost;
// the other saved real ones and answered the notice. This page can learn that the mark is
// gone before its cache holds the user's values, and nothing may run on a default then.
import {
  hashKey,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vitest";
import { type AppSettings, DEFAULT_SETTINGS } from "@/lib/settings/api";
import { disk, putSettings, resetDisk } from "./fixtures/settings-disk";

vi.setConfig({ testTimeout: 60_000 });

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
const h = vi.hoisted(() => ({
  analytics: [] as unknown[][],
  providers: [] as string[],
  excludes: [] as string[][],
  previews: [] as boolean[],
}));
vi.mock("@/lib/analytics", () => ({
  initAnalytics: async (...args: boolean[]) => void h.analytics.push(args),
  syncAnalytics: async (...args: boolean[]) => void h.analytics.push(args),
  track: vi.fn(),
  trackCaughtError: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (original) => ({
  ...(await original<object>()),
  createAiClient: async ({ provider }: AppSettings["ai"]) => {
    h.providers.push(provider);
    throw new Error("no model here");
  },
}));
vi.mock("@/lib/ai/stream", () => ({
  useAiTextStream: () => ({
    run: async ({ provider }: AppSettings["ai"]) => {
      h.providers.push(provider);
      return null;
    },
    cancel: () => undefined,
    reset: () => undefined,
    generating: false,
    text: "",
    status: "",
  }),
}));
vi.mock("@/lib/git/conflict", async (original) => ({
  ...(await original<object>()),
  conflictSides: async (_repo: string, _path: string, exclude: string[]) => {
    h.excludes.push(exclude);
    throw new Error("no sides here");
  },
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<object>()),
  readRepoAiIgnore: async () => [],
  getSecret: async () => "sk-test",
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

// App itself, without what it draws.
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<object>()),
  invoke: async () => undefined,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onFocusChanged: async () => () => undefined }),
}));
vi.mock("@/lib/git/queries", async (original) => ({
  ...(await original<object>()),
  useGitInstalled: () => ({
    isPending: false,
    isError: false,
    isSuccess: true,
  }),
  usePrefetchMyWorkSources: () => undefined,
}));
vi.mock("@/lib/repo-tabs/hooks", () => ({ useRepoTabsLoaded: () => true }));
vi.mock("@/lib/repo-tabs/subscribe", () => ({}));
vi.mock("@/lib/last-checkout/subscribe", () => ({}));
vi.mock("@/lib/parked-writes", () => ({ useQuitGuard: () => undefined }));
vi.mock("@/lib/automations/useBackgroundPrSync", () => ({
  useBackgroundPrSync: () => undefined,
}));
const { nothing } = vi.hoisted(() => ({ nothing: () => undefined }));
vi.mock("@/features/agent/store/app-watch", () => ({ useAgentWatch: nothing }));
vi.mock("@/features/app-menu/useMacAppMenu", () => ({
  useMacAppMenu: nothing,
}));
vi.mock("@/features/launch/useLaunchRequests", () => ({
  useLaunchRequests: nothing,
}));
vi.mock("@/features/notifications/useNotificationClicks", () => ({
  useNotificationClicks: nothing,
}));
vi.mock("@/features/welcome/useRepoDrop", () => ({ useRepoDrop: nothing }));
vi.mock("@/features/repository/useOpenRepoByPath", () => ({
  usePickAndOpenRepo: () => nothing,
}));
vi.mock("@/components/app-announcer", () => ({ AppAnnouncer: nothing }));
vi.mock("@/components/confirm-dialog-host", () => ({
  ConfirmDialogHost: nothing,
}));
vi.mock("@/features/accounts/ReconnectDialog", () => ({
  ReconnectDialog: nothing,
}));
vi.mock("@/features/activity/ActivityDock", () => ({ ActivityStrip: nothing }));
vi.mock("@/features/automations/AutomationHistoryDialog", () => ({
  AutomationHistoryDialogHost: nothing,
}));
vi.mock("@/features/automations/AutomationResultDialog", () => ({
  AutomationResultDialog: nothing,
}));
vi.mock("@/features/explore/ExploreScreen", () => ({ ExploreScreen: nothing }));
vi.mock("@/features/help/HelpScreen", () => ({ HelpScreen: nothing }));
vi.mock("@/features/mywork/MyWorkScreen", () => ({ MyWorkScreen: nothing }));
vi.mock("@/features/notifications/RepoNotificationsDialog", () => ({
  RepoNotificationsDialogHost: nothing,
}));
vi.mock("@/features/repo-tabs/HiddenTabWatchers", () => ({
  HiddenTabWatchers: nothing,
}));
vi.mock("@/features/repo-tabs/RepoTabActions", () => ({
  RepoTabActions: nothing,
}));
vi.mock("@/features/repo-tabs/RepoTabStrip", () => ({ RepoTabStrip: nothing }));
vi.mock("@/features/repository/OpenRepoLensKeeper", () => ({
  OpenRepoLensKeeper: nothing,
}));
vi.mock("@/features/repository/RepositoryView", () => ({
  RepositoryView: nothing,
}));
vi.mock("@/features/settings/SettingsScreen", () => ({
  SettingsScreen: nothing,
}));
vi.mock("@/features/shortcuts/CommandPalette", () => ({
  CommandPalette: nothing,
}));
vi.mock("@/features/shortcuts/ShortcutsDialog", () => ({
  ShortcutsDialog: nothing,
}));
vi.mock("@/features/updates/UpdateChecker", () => ({ UpdateChecker: nothing }));
vi.mock("@/features/updates/WhatsNew", () => ({ WhatsNew: nothing }));
vi.mock("@/features/welcome/CloneRepoDialog", () => ({
  CloneRepoDialog: nothing,
}));
vi.mock("@/features/welcome/CreateRepoDialog", () => ({
  CreateRepoDialog: nothing,
}));
vi.mock("@/features/welcome/GitMissingScreen", () => ({
  GitMissingScreen: nothing,
}));
vi.mock("@/features/welcome/WelcomeScreen", () => ({ WelcomeScreen: nothing }));

const REPO = "C:/repos/shop";
/** What the user gave in the other instance: nothing of it is the default. */
const OWN: AppSettings = {
  ...DEFAULT_SETTINGS,
  ai: { ...DEFAULT_SETTINGS.ai, provider: "ollama", model: "local" },
  reviewAi: { ...DEFAULT_SETTINGS.reviewAi, provider: "ollama", model: "l" },
  aiIgnorePatterns: "secrets/**",
  analyticsEnabled: false,
  fetchLinkPreviews: false,
  seenAnalyticsNotice: true,
};

beforeEach(() => {
  localStorage.clear();
  resetDisk();
  h.analytics.length = 0;
  h.previews.length = 0;
});

it("runs on nothing but the other instance's settings, before and after it has read them", async () => {
  expect(DEFAULT_SETTINGS).toMatchObject({
    analyticsEnabled: true,
    fetchLinkPreviews: true,
    ai: { provider: "anthropic" },
    reviewAi: { provider: "anthropic" },
  });
  putSettings(JSON.stringify({ unchecked: true, settings: DEFAULT_SETTINGS }));
  const { default: App } = await import("@/App");
  const { ConflictResolveView } = await import(
    "@/features/repository/ConflictResolveView"
  );
  const { useAiStream } = await import("@/features/conversations/useAiStream");
  const { useConflictResolve } = await import("@/lib/stores/conflict-resolve");
  const { readAgentIsolation } = await import("@/lib/settings/api");
  const { useSettingsFile } = await import("@/lib/settings/file-state");
  const { settingsKeys, useFetchLinkPreviews } = await import(
    "@/lib/settings/queries"
  );
  const ai: { run?: ReturnType<typeof useAiStream>["run"] } = {};
  function Page({ files }: { files: string[] }) {
    h.previews.push(useFetchLinkPreviews());
    const { run } = useAiStream(REPO);
    ai.run = run;
    return files.map((path) => (
      <ConflictResolveView key={path} repoPath={REPO} path={path} />
    ));
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const cached = () => client.getQueryData<AppSettings>(settingsKeys.settings);
  const tree = (files: string[]) => (
    <QueryClientProvider client={client}>
      <App />
      <Page files={files} />
    </QueryClientProvider>
  );
  const page = render(tree([]));
  await waitFor(() => expect(cached()).toBeDefined());
  await waitFor(() =>
    expect(useSettingsFile.getState().isUnchecked).toBe(true),
  );
  /** Every request a press can start now. */
  const ask = async () => {
    await act(
      async () =>
        void (await ai.run?.(async () => ({ system: "", prompt: "" }))),
    );
    await act(async () => {
      useConflictResolve.getState().startAll(["a.ts", "b.ts"], REPO);
      await vi.waitFor(() =>
        expect(useConflictResolve.getState().prefiltering).toBeNull(),
      );
    });
  };
  await ask();
  expect(h.providers).toEqual([]);
  expect(h.excludes).toEqual([]);

  // The other instance saves and answers. No re-read of the cache lands until it is let go.
  putSettings(OWN);
  const refetch = vi
    .spyOn(client, "refetchQueries")
    .mockResolvedValue(undefined);
  await act(async () => void (await readAgentIsolation()));
  expect(useSettingsFile.getState().isUnchecked).toBe(false);
  expect(cached()?.fetchLinkPreviews).toBe(true);
  page.rerender(tree(["a.ts"]));
  await ask();

  refetch.mockRestore();
  await act(async () => {
    await client.refetchQueries({ queryKey: settingsKeys.settings });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(cached()).toMatchObject({ ai: { provider: "ollama" } });
  page.rerender(tree(["a.ts", "b.ts"]));
  await ask();
  await waitFor(() => expect(h.excludes.length).toBeGreaterThan(4));

  expect(h.analytics.flat()).not.toContain(true);
  expect(h.previews).not.toContain(true);
  expect(new Set(h.providers)).toEqual(new Set(["ollama"]));
  for (const exclude of h.excludes) expect(exclude).toEqual(["secrets/**"]);
  expect(disk.text).toBe(JSON.stringify({ settings: OWN }));
});

it("takes the other instance's settings in by itself, with no notice left to press", async () => {
  putSettings(JSON.stringify({ unchecked: true, settings: DEFAULT_SETTINGS }));
  vi.resetModules();
  const { useSettings } = await import("@/lib/settings/queries");
  const { settingsDoubt } = await import("@/lib/settings/trust");
  const { result } = renderHook(useSettings, {
    wrapper: ({ children }: { children: ReactNode }) => {
      const [client] = useState(() => new QueryClient());
      return (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
    },
  });
  await waitFor(() =>
    expect(settingsDoubt(result.current.data)).toBe("unchecked"),
  );
  putSettings(OWN);
  await waitFor(() => expect(settingsDoubt(result.current.data)).toBeNull(), {
    timeout: 10_000,
  });
  expect(result.current.data?.ai.provider).toBe("ollama");
});

it("stays in doubt when the settings are read while an answer fails", async () => {
  putSettings(JSON.stringify({ unchecked: true, settings: DEFAULT_SETTINGS }));
  vi.resetModules();
  vi.mocked(toast).mockClear();
  const { default: App } = await import("@/App");
  const { settingsKeys, useFetchLinkPreviews } = await import(
    "@/lib/settings/queries"
  );
  const { settingsDoubt } = await import("@/lib/settings/trust");
  function Page() {
    h.previews.push(useFetchLinkPreviews());
    return null;
  }
  const client = new QueryClient();
  const state = () => client.getQueryState<AppSettings>(settingsKeys.settings);
  const doubt = () => settingsDoubt(state()?.data);
  render(
    <QueryClientProvider client={client}>
      <App />
      <Page />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(toast).toHaveBeenCalled());
  await waitFor(() => expect(doubt()).toBe("unchecked"));
  const isRead = () => waitFor(() => expect(state()?.fetchStatus).toBe("idle"));
  await isRead();
  // What the notice holds, which nothing draws here.
  render(vi.mocked(toast).mock.calls[0][1]?.action as ReactNode);
  const keep = () =>
    fireEvent.click(screen.getByRole("button", { name: "Keep defaults" }));

  let write = () => undefined as void;
  disk.saveWait = new Promise<void>((resolve) => {
    write = resolve;
  });
  keep();
  await waitFor(() => expect(disk.writes.at(-1)).toBe("save"));
  let hasBegun = state()?.fetchStatus === "fetching";
  const stop = client.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.action.type === "fetch" &&
      event.query.queryHash === hashKey(settingsKeys.settings)
    )
      hasBegun = true;
  });
  await waitFor(() => expect(hasBegun).toBe(true), { timeout: 10_000 });
  stop();
  // Long enough for a read that doesn't wait.
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(doubt()).toBe("unchecked");
  expect(state()?.fetchStatus).toBe("fetching");
  disk.isSaveFailing = true;
  await act(async () => write());
  await isRead();
  expect(doubt()).toBe("unchecked");
  expect(h.analytics.flat()).not.toContain(true);
  expect(h.previews).not.toContain(true);

  disk.isSaveFailing = false;
  keep();
  await waitFor(() => expect(doubt()).toBeNull());
  await waitFor(() => expect(h.analytics.at(-1)?.[0]).toBe(true));
  expect(h.previews.at(-1)).toBe(true);
  expect(disk.text).toBe(JSON.stringify({ settings: DEFAULT_SETTINGS }));
});
