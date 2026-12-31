import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeptRepositoryView } from "@/features/repository/KeptRepositoryView";
import { RepositoryView } from "@/features/repository/RepositoryView";
import { repoStatusOptions } from "@/lib/git/queries";
import type { RepoStatus } from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";

/** A module whose every export is an inert component or hook; `sidebar`
 *  holds the setting the view reads. */
const { stub, sidebar, mounts, running, watcher } = vi.hoisted(() => ({
  sidebar: { collapsed: true },
  mounts: { count: 0, box: 0, dialog: 0, header: 0 },
  /** The pollers and sweeps running now, one entry per instance. */
  running: [] as string[],
  /** A module like `stub`'s whose hook `name` counts itself while it runs. */
  watcher: (name: string) =>
    new Proxy(
      {},
      {
        get: (_, key) => {
          if (key === name) return () => useRunning(name);
          return key === "then" || typeof key === "symbol"
            ? undefined
            : () => null;
        },
        has: () => true,
      },
    ),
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
// Each mount of RunSlots takes a new number, so a remount shows in the DOM.
vi.mock("@/features/actions/run-slots", async () => {
  const { createElement, useState } = await import("react");
  return {
    RunSlots: () => {
      const [mount] = useState(() => ++mounts.count);
      return createElement(
        "div",
        { "data-testid": "run-slots" },
        String(mount),
      );
    },
  };
});
vi.mock("@/features/actions/useRunNotifications", () =>
  watcher("useRunNotifications"),
);
vi.mock("@/features/code-todos/CodeTodoDetailView", stub);
vi.mock("@/features/code-todos/CodeTodosPanel", stub);
vi.mock("@/features/commit/CommitBox", async () => {
  const { createElement, useState } = await import("react");
  return {
    CommitBox: () => {
      const [mount] = useState(() => ++mounts.box);
      return createElement(
        "div",
        { "data-testid": "commit-box" },
        String(mount),
      );
    },
  };
});
vi.mock("@/features/commit/CommitDialog", async () => {
  const { createElement, useState } = await import("react");
  return {
    CommitDialog: () => {
      const [mount] = useState(() => ++mounts.dialog);
      return createElement(
        "div",
        { "data-testid": "commit-dialog" },
        String(mount),
      );
    },
  };
});
// The diff's props that decide what its file menu offers, as text.
vi.mock("@/features/compare/BranchDiffView", async () => {
  const { createElement } = await import("react");
  return {
    BranchDiffView: ({
      base,
      compare,
      workingTree,
    }: {
      base: string;
      compare: string;
      workingTree?: boolean;
    }) =>
      createElement(
        "div",
        { "data-testid": "branch-diff" },
        `${base}...${compare} workingTree=${workingTree ?? false}`,
      ),
  };
});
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
vi.mock("@/features/pulls/useCleanupResolveWorktrees", () =>
  watcher("useCleanupResolveWorktrees"),
);
vi.mock("@/features/pulls/useWatchPrHeads", () => watcher("useWatchPrHeads"));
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
vi.mock("@/features/repository/RepoHeader", async () => {
  const { createElement, useState } = await import("react");
  return {
    RepoHeader: () => {
      const [mount] = useState(() => ++mounts.header);
      return createElement("div", { "data-testid": "header" }, String(mount));
    },
  };
});
vi.mock("@/features/repository/use-nav-lens-sync", stub);
vi.mock("@/features/repository/usePrNotifications", () =>
  watcher("usePrNotifications"),
);
vi.mock("@/features/repository/useRepoVisibilityProbe", () =>
  watcher("useRepoVisibilityProbe"),
);
vi.mock("@/features/repository/WorktreeRemovalBanner", stub);

function useRunning(name: string) {
  useEffect(() => {
    running.push(name);
    return () => {
      running.splice(running.indexOf(name), 1);
    };
  }, [name]);
}

const A = "C:/Repos/A";
const B = "C:/Repos/B";

// jsdom lays nothing out, so it has no scrollIntoView for the bar's reveal of
// the open tab.
Element.prototype.scrollIntoView ??= () => undefined;

afterEach(() => cleanup());

describe("RepositoryView: the Actions run detail per repository visit", () => {
  it("remounts the run slots after an away-and-back it rendered as one move", () => {
    act(() => {
      useUiStore.setState({
        view: "repo",
        repoPath: A,
        repoName: A,
        repoTab: "actions",
        selectedRunId: 7,
      });
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RepositoryView />
      </QueryClientProvider>,
    );
    const before = screen.getByTestId("run-slots");
    act(() => {
      const visit = useUiStore.getState().repoVisit;
      useUiStore.setState({ repoPath: B, repoVisit: visit + 1 });
      useUiStore.setState({ repoPath: A, repoVisit: visit + 2 });
    });
    const after = screen.getByTestId("run-slots");
    expect(after).not.toBe(before);
    expect(Number(after.textContent)).toBe(Number(before.textContent) + 1);
  });
});

describe("RepositoryView: Compare's All changes", () => {
  it("marks its diff as the checked-out branch's own", () => {
    const client = new QueryClient();
    client.setQueryData(repoStatusOptions(A).queryKey, {
      branch: { name: "feature", detached: false },
      entries: [],
    } as unknown as RepoStatus);
    act(() => {
      useUiStore.setState({
        view: "repo",
        repoPath: A,
        repoName: A,
        repoTab: "compare",
        compareBranch: "main",
        compareCommitHash: null,
      });
    });
    render(
      <QueryClientProvider client={client}>
        <RepositoryView />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("branch-diff")).toHaveTextContent(
      "main...feature workingTree=true",
    );
  });
});

describe("RepositoryView: the commit surfaces per repository visit", () => {
  it.each([
    ["the shown box", "changes", "commit-box"],
    ["the hidden box", "history", "commit-box"],
    ["the dialog", "history", "commit-dialog"],
  ] as const)("remounts %s per visit", (_name, repoTab, surface) => {
    sidebar.collapsed = false;
    act(() => {
      useUiStore.setState({
        view: "repo",
        repoPath: A,
        repoName: A,
        repoTab,
        selectedRunId: null,
      });
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RepositoryView />
      </QueryClientProvider>,
    );
    const before = screen.getByTestId(surface);
    act(() => {
      const visit = useUiStore.getState().repoVisit;
      useUiStore.setState({ repoPath: B, repoVisit: visit + 1 });
      useUiStore.setState({ repoPath: A, repoVisit: visit + 2 });
    });
    const after = screen.getByTestId(surface);
    expect(after).not.toBe(before);
    expect(Number(after.textContent)).toBe(Number(before.textContent) + 1);
  });
});

describe("RepositoryView: under the user guide and back", () => {
  function openKept() {
    act(() => {
      useUiStore.setState({
        view: "repo",
        repoPath: A,
        repoName: A,
        repoTab: "actions",
        selectedRunId: 7,
      });
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <KeptRepositoryView />
      </QueryClientProvider>,
    );
  }

  it("runs each poller and sweep once while shown, and none meanwhile", () => {
    const each = [
      "useCleanupResolveWorktrees",
      "usePrNotifications",
      "useRepoVisibilityProbe",
      "useRunNotifications",
      "useWatchPrHeads",
    ];
    openKept();
    expect([...running].sort()).toEqual(each);
    act(() => useUiStore.getState().openHelp());
    expect(running).toEqual([]);
    act(() => useUiStore.getState().closeHelp());
    expect([...running].sort()).toEqual(each);
  });

  it("starts the header over and keeps the open tab's panels", () => {
    openKept();
    const slots = screen.getByTestId("run-slots");
    const header = Number(screen.getByTestId("header").textContent);
    act(() => useUiStore.getState().openHelp());
    expect(slots).not.toBeVisible();
    act(() => useUiStore.getState().closeHelp());
    expect(slots).toBeVisible();
    expect(screen.getByTestId("run-slots")).toBe(slots);
    expect(screen.getByTestId("header")).toHaveTextContent(String(header + 1));
  });
});
