// A failed sidebar-collapse write restores ONLY sidebarCollapsed onto the
// cache's latest value, so a settings change made meanwhile (a sidebar-tab pick)
// survives; the restore is disk's value, never an older optimistic one; a
// newer collapse change is never rolled back; and a settings read landing
// mid-write never flips the sidebar back. RepositoryView over the real settings
// hooks, a seeded cache and the mocked settings api, every panel stubbed.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepositoryView } from "@/features/repository/RepositoryView";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  loadSettings,
  type SettingsPatch,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import type { SidebarTabs } from "@/lib/sidebar-tabs";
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
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
  saveSettingsMerged: vi.fn(),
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
const PICK: SidebarTabs = ["compare", "tags", "tasks"];

/** What disk holds. */
let stored: AppSettings;

// jsdom lays nothing out, so it has no scrollIntoView for the bar's reveal of
// the open tab.
Element.prototype.scrollIntoView ??= () => undefined;

beforeEach(() => {
  stored = { ...structuredClone(DEFAULT_SETTINGS), sidebarCollapsed: false };
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...structuredClone(patch) };
    return structuredClone(stored);
  });
  act(() => {
    useUiStore.setState({
      view: "repo",
      repoPath: A,
      repoName: A,
      repoTab: "changes",
    });
  });
});

afterEach(() => {
  cleanup();
});

function host() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(stored));
  render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RepositoryView),
    ),
  );
  const cached = () => client.getQueryData<AppSettings>(settingsKeys.settings);
  return { client, cached };
}

/** A save that waits for the test to reject it; the rejecter first waits for
 *  the save to have started. */
function deferredReject() {
  let reject: ((e: Error) => void) | null = null;
  vi.mocked(saveSettingsPatch).mockImplementationOnce(
    () =>
      new Promise((_resolve, r) => {
        reject = r;
      }),
  );
  return async (e: Error) => {
    await waitFor(() => expect(reject).not.toBeNull());
    await act(async () => reject?.(e));
  };
}

/** A save the test resolves by hand, landing the patch on disk. */
function deferredResolve() {
  let resolve: (() => void) | null = null;
  vi.mocked(saveSettingsPatch).mockImplementationOnce(
    (patch: SettingsPatch) =>
      new Promise((r) => {
        resolve = () => {
          stored = { ...stored, ...structuredClone(patch) };
          r(structuredClone(stored));
        };
      }),
  );
  return async () => {
    await waitFor(() => expect(resolve).not.toBeNull());
    await act(async () => resolve?.());
  };
}

describe("RepositoryView's sidebar-collapse rollback", () => {
  it("restores only sidebarCollapsed, keeping a newer sidebar-tab pick", async () => {
    const user = userEvent.setup();
    const { client, cached } = host();
    const reject = deferredReject();
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(cached()?.sidebarCollapsed).toBe(true);
    stored = { ...stored, sidebarTabs: PICK };
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined ? s : { ...s, sidebarTabs: PICK },
      );
    });
    await reject(new Error("disk"));
    await waitFor(() => expect(cached()?.sidebarCollapsed).toBe(false));
    expect(cached()?.sidebarTabs).toEqual(PICK);
  });

  it("skips the restore once a newer collapse change started", async () => {
    const user = userEvent.setup();
    const { client, cached } = host();
    const reject = deferredReject();
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    await user.click(screen.getByRole("button", { name: "Expand sidebar" }));
    await waitFor(() => expect(stored.sidebarCollapsed).toBe(false));
    // Only the first write is still pending, so no seed can land below.
    await waitFor(() => expect(client.isMutating()).toBe(1));
    const writes = vi.spyOn(client, "setQueryData");
    await reject(new Error("disk"));
    expect(writes).not.toHaveBeenCalled();
    expect(cached()?.sidebarCollapsed).toBe(false);
  });

  it("keeps the collapse on screen while a read lands mid-write", async () => {
    const user = userEvent.setup();
    const { client, cached } = host();
    const resolve = deferredResolve();
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    const reads = vi.mocked(loadSettings).mock.calls.length;
    await act(async () => {
      await client.invalidateQueries({ queryKey: settingsKeys.settings });
      // A task for react-query's batched notify to render what the read left.
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(vi.mocked(loadSettings).mock.calls.length).toBeGreaterThan(reads);
    expect(cached()?.sidebarCollapsed).toBe(true);
    expect(
      screen.getByRole("button", { name: "Expand sidebar" }),
    ).toBeInTheDocument();
    await resolve();
    await waitFor(() => expect(stored.sidebarCollapsed).toBe(true));
    expect(cached()?.sidebarCollapsed).toBe(true);
    expect(
      screen.getByRole("button", { name: "Expand sidebar" }),
    ).toBeInTheDocument();
  });

  it("restores disk's state after two writes reject in order", async () => {
    const user = userEvent.setup();
    const { cached } = host();
    const rejectFirst = deferredReject();
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    const rejectSecond = deferredReject();
    await user.click(screen.getByRole("button", { name: "Expand sidebar" }));
    await rejectFirst(new Error("disk"));
    expect(cached()?.sidebarCollapsed).toBe(false);
    await rejectSecond(new Error("disk"));
    expect(cached()?.sidebarCollapsed).toBe(false);
    expect(stored.sidebarCollapsed).toBe(false);
    expect(
      screen.getByRole("button", { name: "Collapse sidebar" }),
    ).toBeInTheDocument();
  });
});
