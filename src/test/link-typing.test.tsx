// Each repository has a commit box of its own, and a switch hands the focus from one to the
// next. The repository view and the commit box are real here; every other panel is a stub.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { leaveTextField } from "@/features/launch/link-focus";
import { RepositoryView } from "@/features/repository/RepositoryView";
import { CloneRepoDialog } from "@/features/welcome/CloneRepoDialog";
import type { LinkRequest } from "@/lib/git/api";
import { useUiStore } from "@/lib/stores/ui";
import { getTransport, installTransport } from "@/lib/transport";

/** A module whose every export is an inert component or hook. */
const { late, stub } = vi.hoisted(() => ({
  /** Holds back the report that a dialog has closed. */
  late: { report: null as Promise<void> | null },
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
vi.mock("@/features/repository/publish-confirm", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("@/features/repository/publish-confirm")
    >();
  return {
    ...real,
    useCloseSettled: (open: boolean) => {
      const settled = real.useCloseSettled(open);
      return {
        ...settled,
        waitClosed: () => late.report ?? settled.waitClosed(),
      };
    },
  };
});
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => ({ recentRepos: [] })),
  addRecentRepo: vi.fn(async () => undefined),
}));
// The reads only: the provider that claims beside them is the app's.
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: async () => undefined,
  }),
);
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

const A = { root: "C:/repos/a", name: "a" };
const B = { root: "C:/repos/b", name: "b" };
const st = () => useUiStore.getState();

afterEach(() => {
  late.report = null;
  act(() => useUiStore.setState(useUiStore.getInitialState(), true));
});

const field = () => screen.getByPlaceholderText("Description (optional)");
beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => undefined;
  act(() => st().openRepo(A));
});

it("a commit message being typed doesn't go on in the repository a link opened", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RepositoryView />
    </QueryClientProvider>,
  );
  await userEvent.type(field(), "Fix the ");
  await act(async () => st().openRepo(B, { onApplied: leaveTextField }));
  await userEvent.keyboard("parser");
  expect(st()).toMatchObject({ repoPath: B.root, commitBody: "" });
  expect(screen.getByRole("tab", { selected: true })).toHaveFocus();
  await act(async () => st().openRepo(A));
  expect(field(), "what was typed before is kept").toHaveValue("Fix the ");
});

const link = (over: Partial<LinkRequest>): LinkRequest => ({
  kind: "link",
  host: "github.com",
  owner: "acme",
  name: "b",
  url: "https://github.com/acme/b",
  pr: null,
  branch: null,
  filepath: null,
  ...over,
});

it.each([
  ["a pull request's", link({ pr: 12 })],
  ["a branch's", link({ branch: "feat/a" })],
])(
  "nor in the clone of %s link, before its closed dialog has reported so",
  async (_n, request) => {
    let finish = (_path: string) => undefined as void;
    let report = () => undefined as void;
    late.report = new Promise<void>((r) => {
      report = r;
    });
    const before = getTransport();
    onTestFinished(() => {
      installTransport(before);
      vi.restoreAllMocks();
    });
    installTransport({
      invoke: ((cmd: string) => {
        if (cmd === "clone_repo")
          return new Promise<string>((r) => {
            finish = r;
          });
        if (cmd === "validate_repo") return Promise.resolve(B);
        return Promise.reject(new Error(`unanswered: ${cmd}`));
      }) as never,
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const clock = vi.spyOn(performance, "now");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const prefill = {
      source: request.url,
      parentDir: "C:/repos",
      link: request,
    };
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <RepositoryView />
          <CloneRepoDialog
            open={open}
            onOpenChange={setOpen}
            prefill={prefill}
          />
        </>
      );
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Host />
      </QueryClientProvider>,
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Clone a repository",
    });
    // A press in the first moment is taken for one meant for something else.
    clock.mockReturnValue(performance.now() + 10_000);
    const path = within(dialog).getByRole("textbox", { name: "Local path" });
    await userEvent.clear(path);
    await userEvent.type(path, "C:/repos");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Clone" }),
    );
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    clock.mockRestore();
    await userEvent.type(field(), "Fix the ");
    await act(async () => finish(B.root));
    await waitFor(() => expect(st().repoPath).toBe(B.root));
    await userEvent.keyboard("parser");
    expect(st()).toMatchObject({ repoPath: B.root, commitBody: "" });
    expect(st().selectedPr).toBeNull();
    expect(screen.getByRole("tab", { selected: true })).toHaveFocus();
    // The dialog hands focus back only then.
    act(() => field().focus());
    await act(async () => report());
    expect(screen.getByRole("tab", { selected: true })).toHaveFocus();
    await act(async () => st().openRepo(A));
    expect(field(), "what was typed before is kept").toHaveValue("Fix the ");
  },
);
