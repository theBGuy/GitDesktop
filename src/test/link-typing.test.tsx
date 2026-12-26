// The commit box is one component for whatever repository is open, so its field outlives a
// switch. The repository view and the commit box are real here; every other panel is a stub.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { leaveTextField } from "@/features/launch/link-focus";
import { RepositoryView } from "@/features/repository/RepositoryView";
import { useUiStore } from "@/lib/stores/ui";

/** A module whose every export is an inert component or hook. */
const { stub } = vi.hoisted(() => ({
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
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useRepoStatus: () => ({
    data: { branch: { name: "main", oid: "1111111" }, entries: [] },
  }),
  useWorkingLineStats: () => ({ data: undefined }),
}));
vi.mock("@/lib/branch-rules/queries", () => ({
  useEffectiveBranchRules: () => ({}),
  useEffectiveBranchRulesSettling: () => false,
}));
vi.mock("@/lib/branch-rules/match", () => ({
  requiresPullRequest: () => false,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { sidebarCollapsed: false, hotkeys: {} } }),
  useAiEnabled: () => false,
  useAiConfigured: () => false,
  useRepoAlias: () => null,
}));
vi.mock("@/features/commit/CoAuthorPicker", stub);
vi.mock("@/features/actions/ActionsPanel", stub);
vi.mock("@/features/actions/RunDetailView", stub);
vi.mock("@/features/actions/run-slots", stub);
vi.mock("@/features/actions/useRunNotifications", stub);
vi.mock("@/features/code-todos/CodeTodoDetailView", stub);
vi.mock("@/features/code-todos/CodeTodosPanel", stub);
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

const A = { root: "C:/repos/a", name: "a" };
const B = { root: "C:/repos/b", name: "b" };
const st = () => useUiStore.getState();

afterEach(() =>
  act(() => useUiStore.setState(useUiStore.getInitialState(), true)),
);

it("a commit message being typed doesn't go on in the repository a link opened", async () => {
  Element.prototype.scrollIntoView ??= () => undefined;
  act(() => st().openRepo(A));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RepositoryView />
    </QueryClientProvider>,
  );
  const field = screen.getByPlaceholderText("Description (optional)");
  await userEvent.type(field, "Fix the ");
  await act(async () => st().openRepo(B, { onApplied: leaveTextField }));
  expect(
    screen.getByPlaceholderText("Description (optional)"),
    "the same field, now of the other repository",
  ).toBe(field);
  await userEvent.keyboard("parser");
  expect(st()).toMatchObject({ repoPath: B.root, commitBody: "" });
  expect(screen.getByRole("tab", { selected: true })).toHaveFocus();
  await act(async () => st().openRepo(A));
  expect(field, "what was typed before is kept").toHaveValue("Fix the ");
});
