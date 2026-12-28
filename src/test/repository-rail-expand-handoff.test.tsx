// RepositoryView's collapsed bar under Top: a press on a tab outside the pins
// expands the sidebar and hands focus to the row's toggle (the bar unmounts),
// even when an earlier expansion is already cached but not yet rendered (the
// real field writer then writes nothing and answers false).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { RepositoryView } from "@/features/repository/RepositoryView";
import {
  type AppSettings,
  loadSettings,
  type SettingsPatch,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

/** A module whose every export is an inert component or hook; `sidebar`
 *  holds the setting the view reads. */
const { stub, sidebar } = vi.hoisted(() => ({
  sidebar: { collapsed: true },
  stub: () =>
    new Proxy(
      {},
      {
        get: (_, key) =>
          key === "then" || typeof key === "symbol" ? undefined : () => null,
        has: () => true,
      },
    ),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTitle: async () => undefined }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { sidebarCollapsed: sidebar.collapsed } }),
  useAiEnabled: () => false,
  useRepoAlias: () => null,
}));
// The real field writer saves through this seam; each save waits for the test.
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));
// The view's repository reads, refused as the bare transport would.
const { refuse } = vi.hoisted(() => ({
  refuse: async (): Promise<never> => {
    throw new Error("not under test");
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(refuse),
  forgeStatus: vi.fn(refuse),
  gitRemotes: vi.fn(refuse),
  forgeSessionHealth: vi.fn(refuse),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: vi.fn(refuse),
  repoIdentityStrict: vi.fn(refuse),
}));
// The view's app-data store reads open the plugin store past the test transport;
// they answer neutral here: no Jira link, no tasks.
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(async () => null),
}));
vi.mock("@/lib/scripts/store", async (importOriginal) => {
  const { EMPTY_SCRIPTS } = await import("@/lib/scripts/types");
  return {
    ...(await importOriginal<typeof import("@/lib/scripts/store")>()),
    loadScripts: vi.fn(async () => EMPTY_SCRIPTS),
  };
});
vi.mock("@/features/actions/ActionsPanel", stub);
vi.mock("@/features/actions/RunDetailView", stub);
vi.mock("@/features/actions/run-slots", stub);
vi.mock("@/features/actions/useRunNotifications", stub);
vi.mock("@/features/code-todos/CodeTodoDetailView", stub);
vi.mock("@/features/code-todos/CodeTodosPanel", stub);
vi.mock("@/features/commit/CommitBox", stub);
vi.mock("@/features/commit/CommitDialog", stub);
vi.mock("@/features/compare/BranchDiffView", stub);
vi.mock("@/features/compare/ComparePanel", stub);
vi.mock("@/features/discussions/DiscussionsPanel", stub);
vi.mock("@/features/discussions/DiscussionView", stub);
vi.mock("@/features/history/BlameDialog", stub);
vi.mock("@/features/history/BlameFilePickerDialog", stub);
vi.mock("@/features/history/CommitDetailView", stub);
vi.mock("@/features/history/HistoryDetailPane", stub);
vi.mock("@/features/history/HistoryPanel", stub);
vi.mock("@/features/issues/IssuesPanel", stub);
vi.mock("@/features/issues/JiraIssueView", stub);
vi.mock("@/features/issues/LocalIssueView", stub);
vi.mock("@/features/issues/RemoteIssueView", stub);
vi.mock("@/features/projects/ProjectsBoardPanel", stub);
vi.mock("@/features/pulls/CreateLocalPrDialog", stub);
vi.mock("@/features/pulls/LocalPrView", stub);
vi.mock("@/features/pulls/PullRequestsPanel", stub);
vi.mock("@/features/pulls/RemotePrView", stub);
vi.mock("@/features/pulls/useCleanupResolveWorktrees", stub);
vi.mock("@/features/pulls/useWatchPrHeads", stub);
vi.mock("@/features/scripts/RunTaskPicker", stub);
vi.mock("@/features/scripts/TaskRunConfirm", stub);
vi.mock("@/features/scripts/TaskRunView", stub);
vi.mock("@/features/scripts/TasksPanel", stub);
vi.mock("@/features/security-findings/FindingDetailView", stub);
vi.mock("@/features/security-findings/FindingsPanel", stub);
vi.mock("@/features/tags/TagDetailView", stub);
vi.mock("@/features/tags/TagsPanel", stub);
vi.mock("@/features/repository/AppCreateHotkeys", stub);
vi.mock("@/features/repository/ChangesPanel", stub);
vi.mock("@/features/repository/insights/InsightsPanel", stub);
vi.mock("@/features/repository/OpRecoveryBanner", stub);
vi.mock("@/features/repository/PrCreateBanner", stub);
vi.mock("@/features/repository/PublishPendingBanner", stub);
vi.mock("@/features/repository/RepoHeader", stub);
vi.mock("@/features/repository/use-nav-lens-sync", stub);
vi.mock("@/features/repository/usePrNotifications", stub);
vi.mock("@/features/repository/useRepoVisibilityProbe", stub);
vi.mock("@/features/repository/WorktreeRemovalBanner", stub);

// jsdom lays nothing out, so it has no scrollIntoView for the bar's reveal of
// the open tab.
Element.prototype.scrollIntoView ??= () => undefined;

let client: QueryClient;

/** Every settings patch the writer sent, held until the test settles it. */
const saves: {
  patch: SettingsPatch;
  resolve: (s: AppSettings) => void;
  reject: (e: Error) => void;
}[] = [];
beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () => ({
    ...DEFAULT_SETTINGS,
  }));
  vi.mocked(saveSettingsPatch).mockImplementation(
    (patch) =>
      new Promise((resolve, reject) => saves.push({ patch, resolve, reject })),
  );
});
afterEach(async () => {
  // Settled as written, after the test's own assertions.
  await act(async () => {
    for (const s of saves.splice(0))
      s.resolve({ ...DEFAULT_SETTINGS, ...s.patch });
  });
  cleanup();
  sidebar.collapsed = true;
});
afterAll(() => expect(unmockedCommands).toEqual([]));

/** Mounts collapsed under Top and presses Compare (outside the pins), so the
 *  sidebar expands and the hand-off frame is scheduled in the expansion's
 *  commit. Returns the expanded toggle. */
function expandFromBar() {
  act(() => {
    useUiStore.setState({
      view: "repo",
      repoPath: "C:/Repos/A",
      repoName: "A",
      repoTab: "changes",
    });
  });
  client = new QueryClient();
  client.setQueryData(settingsKeys.settings, {
    ...DEFAULT_SETTINGS,
    sidebarCollapsed: true,
  });
  render(
    <QueryClientProvider client={client}>
      <RepositoryView />
    </QueryClientProvider>,
  );
  const compare = document.querySelector<HTMLElement>(
    '[data-rail-tab="compare"]',
  );
  if (compare === null) throw new Error("no bar Compare button");
  sidebar.collapsed = false;
  fireEvent.click(compare);
  const expanded = document.querySelector<HTMLElement>(
    'button[aria-expanded="true"][aria-controls]',
  );
  if (expanded === null) throw new Error("the expansion hasn't committed");
  return expanded;
}

/** One animation frame, queued after the hand-off's. */
const frame = () =>
  act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

/** A button appended to the detail pane, for focus to move to. */
function paneButton() {
  const main = document.querySelector("main");
  if (main === null) throw new Error("no detail pane");
  const button = document.createElement("button");
  main.append(button);
  return button;
}

describe("RepositoryView: the expansion's hand-off frame", () => {
  afterEach(() => {
    // The expansion's save is still held, so no rollback reached the frame.
    expect(saves.map((s) => s.patch)).toEqual([{ sidebarCollapsed: false }]);
    for (const b of document.querySelectorAll("main > button")) b.remove();
  });

  it("leaves focus the user's press moved into the detail pane", async () => {
    expandFromBar();
    const inPane = paneButton();
    fireEvent.pointerDown(inPane);
    act(() => inPane.focus());
    await frame();
    expect(document.activeElement).toBe(inPane);
  });

  // The newly shown detail view's own landing: no gesture, so it loses.
  it("takes focus a programmatic move put in the detail pane", async () => {
    const toggle = expandFromBar();
    const inPane = paneButton();
    act(() => inPane.focus());
    await frame();
    expect(document.activeElement).toBe(toggle);
  });

  it("takes focus from <body> after a press", async () => {
    const toggle = expandFromBar();
    fireEvent.pointerDown(document.body);
    expect(document.activeElement).toBe(document.body);
    await frame();
    expect(document.activeElement).toBe(toggle);
  });

  // A key still held from the press that collapsed or expanded repeats.
  it("counts no auto-repeat keydown as a gesture", async () => {
    const toggle = expandFromBar();
    const inPane = paneButton();
    fireEvent.keyDown(inPane, { key: "Enter", repeat: true });
    act(() => inPane.focus());
    await frame();
    expect(document.activeElement).toBe(toggle);
  });

  it("leaves focus a fresh key's move put in the detail pane", async () => {
    expandFromBar();
    const inPane = paneButton();
    fireEvent.keyDown(window, { key: "Tab" });
    act(() => inPane.focus());
    await frame();
    expect(document.activeElement).toBe(inPane);
  });
});

describe("RepositoryView: the expansion's settings write", () => {
  // The rollback comes from the save this test fails, never the real store.
  it("rolls the cached expansion back when the save the test fails rejects", async () => {
    expandFromBar();
    await waitFor(() =>
      expect(saves.map((s) => s.patch)).toEqual([{ sidebarCollapsed: false }]),
    );
    const cached = () =>
      client.getQueryData<AppSettings>(settingsKeys.settings)?.sidebarCollapsed;
    expect(cached()).toBe(false);
    await act(async () => saves.splice(0)[0].reject(new Error("disk")));
    await waitFor(() => expect(cached()).toBe(true));
  });
});

describe("RepositoryView: a collapsed bar press over a pending expansion", () => {
  // Kills: a writer that answers the helper's false past its render guard.
  it("still hands focus to the expanded toggle", async () => {
    act(() => {
      useUiStore.setState({
        view: "repo",
        repoPath: "C:/Repos/A",
        repoName: "A",
        repoTab: "changes",
      });
    });
    // The cache already holds the expansion, so the writer writes nothing.
    const client = new QueryClient();
    client.setQueryData(settingsKeys.settings, {
      ...DEFAULT_SETTINGS,
      sidebarCollapsed: false,
    });
    render(
      <QueryClientProvider client={client}>
        <RepositoryView />
      </QueryClientProvider>,
    );
    // Compare sits outside the default pins.
    const compare = document.querySelector<HTMLElement>(
      '[data-rail-tab="compare"]',
    );
    if (compare === null) throw new Error("no bar Compare button");
    // An earlier expansion's patch is cached; its commit hasn't rendered.
    sidebar.collapsed = false;
    // A bare click: user-event's pointer sequence re-renders the view first,
    // which would read the expansion below before the press lands.
    fireEvent.click(compare);
    expect(useUiStore.getState().repoTab).toBe("compare");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.querySelector('button[aria-expanded="true"][aria-controls]'),
      ),
    );
    expect(document.activeElement?.tagName).toBe("BUTTON");
  });

  // Focus starts on <body> and the press's own focus goes nowhere, so nothing
  // in the sidebar holds focus and only the Top fallback arms the hand-off.
  // Kills: a writer whose pending-expansion answer reads false.
  it("hands focus to the toggle when the pressed button takes none", async () => {
    act(() => {
      useUiStore.setState({
        view: "repo",
        repoPath: "C:/Repos/A",
        repoName: "A",
        repoTab: "changes",
      });
    });
    const client = new QueryClient();
    client.setQueryData(settingsKeys.settings, {
      ...DEFAULT_SETTINGS,
      sidebarCollapsed: false,
    });
    render(
      <QueryClientProvider client={client}>
        <RepositoryView />
      </QueryClientProvider>,
    );
    const compare = document.querySelector<HTMLElement>(
      '[data-rail-tab="compare"]',
    );
    if (compare === null) throw new Error("no bar Compare button");
    const focus = vi
      .spyOn(compare, "focus")
      .mockImplementation(() => undefined);
    expect(document.activeElement).toBe(document.body);
    sidebar.collapsed = false;
    fireEvent.click(compare);
    expect(focus).toHaveBeenCalled();
    expect(useUiStore.getState().repoTab).toBe("compare");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.querySelector('button[aria-expanded="true"][aria-controls]'),
      ),
    );
  });
});
