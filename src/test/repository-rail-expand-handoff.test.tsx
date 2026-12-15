// RepositoryView's collapsed rail: picking a secondary tab from its More menu
// expands the sidebar and hands focus to the expanded toggle, even when an
// earlier expansion is already cached but not yet rendered (the real field
// writer then writes nothing and answers false).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryView } from "@/features/repository/RepositoryView";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";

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
  useSaveSettings: () => ({ mutateAsync: async () => undefined }),
}));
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

afterEach(() => {
  cleanup();
  sidebar.collapsed = true;
});

describe("RepositoryView: a rail pick over a pending expansion", () => {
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
    const user = userEvent.setup();
    const more = document.querySelector<HTMLElement>('[data-rail-tab="more"]');
    if (more === null) throw new Error("no rail More trigger");
    await user.click(more);
    const item = (await screen.findAllByRole("menuitem"))[0];
    // An earlier expansion's patch is cached; its commit hasn't rendered.
    sidebar.collapsed = false;
    await user.click(item);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.querySelector('button[aria-expanded="true"][aria-controls]'),
      ),
    );
    expect(document.activeElement?.tagName).toBe("BUTTON");
  });
});
