// RepositoryView mounts both hoisted create dialogs once, outside the tab
// panels, and hands each what the ui store holds.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { RepositoryView } from "@/features/repository/RepositoryView";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

/** A module whose every export is an inert component or hook; `seen` holds the
 *  props each dialog's mount last rendered with. */
const { stub, seen } = vi.hoisted(() => ({
  seen: { local: [] as object[], forge: [] as object[] },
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

vi.mock("@/features/pulls/CreateLocalPrDialog", () => ({
  CreateLocalPrDialog: (props: object) => {
    seen.local.push(props);
    return <div data-testid="local" />;
  },
}));
vi.mock("@/features/pulls/CreatePrDialog", () => ({
  ForgePrCreateHost: (props: object) => {
    seen.forge.push(props);
    return <div data-testid="forge" />;
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTitle: async () => undefined }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { sidebarCollapsed: false } }),
  useAiEnabled: () => false,
  useRepoAlias: () => null,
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

Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/Repos/A";

beforeEach(() => {
  seen.local.length = 0;
  seen.forge.length = 0;
  useUiStore.setState({
    view: "repo",
    repoPath: REPO,
    repoName: "A",
    repoTab: "changes",
    localPrCreate: null,
  });
});
afterAll(() => expect(unmockedCommands).toEqual([]));

it("hands both dialogs the store's seeds, from one mount each", () => {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <RepositoryView />
    </QueryClientProvider>,
  );
  expect(view.getAllByTestId("local")).toHaveLength(1);
  expect(view.getAllByTestId("forge")).toHaveLength(1);
  // Outside every tab panel, which hides with its tab.
  for (const id of ["local", "forge"])
    expect(view.getByTestId(id).closest("main, aside")).toBeNull();
  expect(seen.forge.at(-1)).toEqual({ repoPath: REPO });
  expect(seen.local.at(-1)).toMatchObject({ open: false });

  const seed = {
    defaultHead: "feat",
    defaultBase: "main",
    title: "Words",
    body: "More words",
    stays: true,
  };
  act(() => useUiStore.getState().openLocalPrCreate(seed));
  expect(seen.local.at(-1)).toMatchObject({
    repoPath: REPO,
    defaultHead: "feat",
    defaultBase: "main",
    seedText: { title: "Words", body: "More words" },
    stays: true,
    open: true,
  });
});
