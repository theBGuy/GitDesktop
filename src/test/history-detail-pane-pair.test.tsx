// RepositoryView hands History's detail pane its commit and its picks. Both come
// from one deferred value, so no render pairs one selection's picks with
// another's commit. The real view over the real store; every panel is a stub and
// the pane records what it is given.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { createElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { RepositoryView } from "@/features/repository/RepositoryView";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  loadSettings,
} from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import { type CommitPicks, useUiStore } from "@/lib/stores/ui";

interface Given {
  repoPath: string;
  hash: string | null;
  picks: CommitPicks | null;
}
const { stub, given } = vi.hoisted(() => ({
  given: [] as unknown[],
  /** A module whose every export is an inert component or hook. */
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
}));
vi.mock("@/features/history/HistoryDetailPane", () => ({
  HistoryDetailPane: (props: Given) => {
    given.push(props);
    return null;
  },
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

const REPO = "C:/Repos/A";
const OTHER = "C:/Repos/B";
/** Non-zero hex, so the oid-width guard never reads a zero run. */
const ROWS = ["a", "b", "c", "d"].map(
  (c) => c + "bcdef01234".repeat(4).slice(1),
);

beforeEach(() => {
  given.length = 0;
  vi.mocked(loadSettings).mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
  act(() => {
    useUiStore.setState({
      view: "repo",
      repoPath: REPO,
      repoName: "A",
      repoTab: "history",
      selectedCommitHash: null,
      commitPicks: null,
    });
  });
});

function host() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData<AppSettings>(
    settingsKeys.settings,
    structuredClone(DEFAULT_SETTINGS),
  );
  render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RepositoryView),
    ),
  );
}
const pairs = () =>
  (given as Given[]).map(({ repoPath, hash, picks }) =>
    [
      repoPath,
      hash?.[0] ?? "-",
      picks?.hashes.map((h) => h[0]).join("") ?? "-",
    ].join(" "),
  );
const steps = () => pairs().filter((p, i, all) => p !== all[i - 1]);

it("never gives the pane one selection's picks with another's commit", () => {
  host();
  const { pickCommits } = useUiStore.getState();
  const pick = (to: number) =>
    act(() =>
      pickCommits(ROWS[to], {
        hashes: ROWS.slice(0, to + 1),
        anchor: ROWS[0],
        unbroken: true,
      }),
    );
  for (const to of [0, 1, 2, 3]) pick(to);
  // From a commit opened with no picks straight to several: a null value never
  // lags, so picks deferred by themselves would arrive ahead of their commit.
  act(() => useUiStore.getState().openCommit(ROWS[0]));
  for (const to of [2, 0]) pick(to);
  act(() => useUiStore.getState().clearSelectedCommit());
  const real = new Set([
    `${REPO} - -`,
    `${REPO} a a`,
    `${REPO} a -`,
    `${REPO} b ab`,
    `${REPO} c abc`,
    `${REPO} d abcd`,
  ]);
  expect(steps().filter((p) => !real.has(p))).toEqual([]);
  // Every step arrived, and the first pick was never given as nothing.
  expect(new Set(steps())).toEqual(real);
  expect(steps().slice(0, 2)).toEqual([`${REPO} - -`, `${REPO} a a`]);
  expect(steps().at(-1)).toBe(`${REPO} - -`);
});

it("gives several picks that stand beside no commit, and never one repository's to another", () => {
  host();
  const picks = { hashes: ROWS.slice(1, 3), anchor: ROWS[1], unbroken: true };
  act(() =>
    useUiStore.setState({ selectedCommitHash: null, commitPicks: picks }),
  );
  expect(steps().at(-1)).toBe(`${REPO} - bc`);
  act(() =>
    useUiStore.setState((s) => ({
      repoPath: OTHER,
      repoVisit: s.repoVisit + 1,
      selectedCommitHash: ROWS[3],
      commitPicks: null,
    })),
  );
  expect(new Set(steps().filter((p) => p.startsWith(OTHER)))).toEqual(
    new Set([`${OTHER} d -`]),
  );
});
