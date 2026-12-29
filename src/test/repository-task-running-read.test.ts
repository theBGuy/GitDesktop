import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryView } from "@/features/repository/RepositoryView";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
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

const A = "C:/Repos/A";
const B = "C:/Repos/B";

/** The collapsed bar's button for a tab. */
function barButton(tab: string): HTMLElement {
  const nav = screen.getByRole("navigation", { name: "Repository tabs" });
  const button = nav.querySelector(`[data-rail-tab="${tab}"]`);
  if (!(button instanceof HTMLElement)) throw new Error(`no ${tab} button`);
  return button;
}

/** The control the Tasks tab sits behind in the mode shown: the collapsed
 *  bar's Tasks button, or the expanded tab strip's More. */
function tasksControl(): HTMLElement {
  if (sidebar.collapsed) return barButton("tasks");
  // Named for the open tab while that tab is in More, so found by its menu.
  const more = within(screen.getByRole("tablist"))
    .getAllByRole("button")
    .find((b) => b.getAttribute("aria-haspopup") === "menu");
  if (!more) throw new Error("no More button");
  return more;
}

/** What that control shows of a running task: its dot and its title. */
function indicator(): { dot: boolean; title: string | null } {
  const control = tasksControl();
  return {
    dot: control.querySelector("span.rounded-full") !== null,
    title: control.getAttribute("title"),
  };
}

/** `exited` keeps the run in its folder, as the store does after an exit:
 *  unseen until its Tasks tab shows or it is dismissed, then seen. */
function setRun(
  folder: string | null,
  state: "running" | "exited unseen" | "exited seen" = "running",
) {
  act(() => {
    useTaskRunStore.setState({
      runs:
        folder === null
          ? {}
          : {
              [taskFolderKey(folder)]: {
                folder,
                status: state === "running" ? "running" : "exited",
                seen: state !== "exited unseen",
              } as ActiveRun,
            },
    });
  });
}

function showTab(tab: "insights" | "tasks") {
  act(() => {
    useUiStore.setState({ repoTab: tab });
  });
}

// jsdom lays nothing out, so it has no scrollIntoView for the bar's reveal of
// the open tab.
Element.prototype.scrollIntoView ??= () => undefined;

afterEach(() => {
  cleanup();
  setRun(null);
});

describe.each([
  ["collapsed bar", true, "Tasks — a task is running", "Tasks"],
  ["expanded tab strip", false, "A task is running", null],
])("RepositoryView's %s", (_mode, collapsed, runningTitle, idleTitle) => {
  it("marks the Tasks control while the open folder runs a task, off the Tasks tab only", () => {
    sidebar.collapsed = collapsed;
    act(() => {
      useUiStore.setState({
        view: "repo",
        repoPath: A,
        repoName: A,
        repoTab: "insights",
      });
    });
    render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(RepositoryView),
      ),
    );
    // A tab outside the row is showing; the bar marks its own button.
    if (collapsed)
      expect(barButton("insights")).toHaveAttribute("aria-current", "page");
    const idle = { dot: false, title: idleTitle };
    expect(indicator()).toEqual(idle);

    setRun(A);
    expect(indicator()).toEqual({ dot: true, title: runningTitle });

    // The Tasks tab shows the run itself.
    showTab("tasks");
    expect(indicator().dot).toBe(false);

    // Another folder's run never marks this one.
    showTab("insights");
    setRun(B);
    expect(indicator()).toEqual(idle);

    // A finished run stays in the open folder, unseen and then dismissed,
    // and marks nothing.
    setRun(A);
    expect(indicator()).toEqual({ dot: true, title: runningTitle });
    setRun(A, "exited unseen");
    expect(indicator()).toEqual(idle);
    setRun(A, "exited seen");
    expect(indicator()).toEqual(idle);
  });
});
