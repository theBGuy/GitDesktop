import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionsPanel } from "@/features/actions/ActionsPanel";
import { ComparePanel } from "@/features/compare/ComparePanel";
import { DiscussionsPanel } from "@/features/discussions/DiscussionsPanel";
import { InsightsPanel } from "@/features/repository/insights/InsightsPanel";
import { TasksPanel } from "@/features/scripts/TasksPanel";
import { FindingsPanel } from "@/features/security-findings/FindingsPanel";
import { SessionList } from "@/features/sessions/SessionList";
import { type AgentSession, useSessionsStore } from "@/features/sessions/store";
import {
  forgeStatus,
  ghDiscussionCategories,
  ghDiscussionList,
  ghTokenScopes,
  gitRemotes,
} from "@/lib/git/api";
import type {
  DiscussionInfo,
  ForgeImplemented,
  ForgeStatus,
} from "@/lib/git/types";
import type {
  DependabotAlertOut,
  DependabotAlertsOut,
} from "@/lib/github/security-findings";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { type ListScrollKey, useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";

import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitRemotes: vi.fn(),
  ghDiscussionCategories: vi.fn(),
  ghDiscussionList: vi.fn(),
  ghTokenScopes: vi.fn(),
}));
// The findings reads call the backend directly; each case serves them by command.
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  // A session-store hydrate can start before any case sets an answer.
  invoke: vi.fn(async (cmd: string) =>
    cmd === "transcript_load_all"
      ? []
      : Promise.reject(new Error(`unmocked command: ${cmd}`)),
  ),
}));

// Insights' scans answer per repository from `insightsArm`: "content" draws the
// sections, "pending" keeps the skeleton.
const insightsArm = vi.hoisted(() => new Map<string, "content" | "pending">());
// Compare's comparison per repository; an absent entry is a pending read.
const comparisons = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/git/queries", async (importOriginal) => {
  const read = (data: unknown) => ({
    data,
    error: null,
    isPending: data === undefined,
    isError: false,
    isPaused: false,
    isFetching: false,
    isPlaceholderData: false,
    refetch: () => Promise.resolve(),
  });
  return {
    ...(await importOriginal<typeof import("@/lib/git/queries")>()),
    useRepoStats: (repo: string) =>
      read(
        insightsArm.get(repo) === "pending"
          ? undefined
          : {
              commitCount: 12,
              contributorCount: 1,
              topContributors: [{ name: "Ada", commits: 9 }],
              branchCount: 3,
              tagCount: 1,
              trackedFiles: 40,
              totalLines: 900,
              trackedBytes: 4096,
              gitDirBytes: 8192,
              firstCommitDate: null,
              lastCommitDate: null,
              languages: [],
            },
      ),
    useRepoStatus: () => read({ branch: { name: "main" } }),
    useDefaultBranch: () => read("main"),
    useBranchStats: () => read(undefined),
    useCompareBranches: (repo: string) => read(comparisons.get(repo)),
  };
});

// Global tasks, so both repositories list them.
const { tasks } = vi.hoisted(() => ({
  tasks: Array.from({ length: 30 }, (_, i) => ({
    id: `t${i + 1}`,
    name: `Task ${i + 1}`,
    description: "",
    interpreter: "powershell",
    source: { kind: "inline", body: "" },
    args: "",
    scope: "global",
  })),
}));
vi.mock("@/lib/scripts/queries", () => {
  const mutation = () => ({
    mutateAsync: vi.fn(),
    isPending: false,
    variables: undefined,
  });
  return {
    useScripts: () => ({
      data: { enabled: true, tasks },
      isPending: false,
      isError: false,
      error: null,
    }),
    useSetTasksEnabled: mutation,
    useAddTask: mutation,
    useUpdateTask: mutation,
    useRemoveTask: mutation,
    useTaskRepoKeys: (repo: string | null) => ({
      keys: repo ? [repo] : [],
      settled: true,
    }),
  };
});

// Both repositories have tabs, so the store's own landings save and restore
// their places, list scroll included.
const tabbed = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/repo-tabs/store")>();
  return {
    ...real,
    tabForPath: (path: string | null) =>
      path !== null && tabbed.has(path)
        ? ({ identity: path, path, name: path } as RepoTabEntry)
        : real.tabForPath(path),
  };
});

const A = "C:/repo-a";
const B = "C:/repo-b";

const st = () => useUiStore.getState();
const openRepo = (root: string) =>
  act(() => st().openRepo({ root, name: root }));

function status(ready = true): ForgeStatus {
  return {
    provider: "github",
    installed: true,
    authenticated: ready,
    repo: "owner/repo",
    host: "github.com",
    login: "me",
    capabilities: {
      pullRequests: true,
      draftPrs: true,
      issues: true,
      labels: true,
      milestones: true,
      reactions: true,
      discussions: true,
      stars: true,
      ci: true,
      webhooks: true,
      approvals: true,
      securityFindings: true,
    },
    implemented: {} as ForgeImplemented,
  };
}

/** A read whose answer the test supplies later. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Renders `panel` under the store's live path, as RepositoryView passes it. */
function renderLive(panel: (repo: string) => ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  function Live() {
    const repo = useUiStore((s) => s.repoPath) ?? "";
    return <>{panel(repo)}</>;
  }
  render(
    <QueryClientProvider client={client}>
      <Live />
    </QueryClientProvider>,
  );
  return client;
}

/** jsdom lays nothing out and has no `Element.scrollTo`: a 600px viewport over
 *  a long scroll range, 32px virtual rows, and a `scrollTo` that applies its
 *  write. */
function layoutShims() {
  const undo: (() => void)[] = [];
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  define(Element.prototype, "scrollTo", {
    writable: true,
    value(this: Element, options?: ScrollToOptions) {
      if (typeof options?.top !== "number") return;
      this.scrollTop = options.top;
    },
  });
  define(HTMLElement.prototype, "clientHeight", { get: () => 600 });
  define(HTMLElement.prototype, "clientWidth", { get: () => 300 });
  define(HTMLElement.prototype, "scrollHeight", { get: () => 100_000 });
  define(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      return this.hasAttribute("data-index") ? 32 : 0;
    },
  });
  return () => {
    for (const u of undo.reverse()) u();
  };
}

/** What setup.ts's transport does with a command no case serves. */
function unmocked(cmd: string): never {
  unmockedCommands.push(cmd);
  throw new Error(`unmocked command: ${cmd}`);
}

/** The backend every case shares: no persisted agent sessions. */
async function backend(cmd: string): Promise<unknown> {
  if (cmd === "transcript_load_all") return [];
  return unmocked(cmd);
}

let restoreShims: () => void = () => undefined;
beforeEach(() => {
  vi.clearAllMocks();
  __resetListScrollForTests();
  tabbed.add(A);
  tabbed.add(B);
  insightsArm.clear();
  comparisons.clear();
  useUiStore.setState({
    view: "repo",
    repoPath: A,
    listFilters: useUiStore.getInitialState().listFilters,
    listScroll: useUiStore.getInitialState().listScroll,
  });
  vi.mocked(invoke).mockImplementation(async (cmd) => backend(cmd));
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(status());
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(ghTokenScopes).mockResolvedValue({
    scopes: ["repo"],
    classic: true,
  });
  restoreShims = layoutShims();
});
afterEach(() => {
  // Unmounted first, so no mounted panel renders the store's reset.
  cleanup();
  restoreShims();
  tabbed.clear();
  __resetRepoPlacesForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  // A session-store hydrate can still be in flight.
  vi.mocked(invoke).mockImplementation(async (cmd) => backend(cmd));
});

/** Scrolls A's list to 300, visits B (whose visit starts the shared node at the
 *  top) and scrolls it to 20, then returns to A. `scroller` waits for the repo's
 *  content and answers the node the user scrolls. */
async function scrollAwayAndBack(
  tab: ListScrollKey,
  scroller: (repo: string) => Promise<HTMLElement>,
  beforeReturn: () => void = () => undefined,
) {
  const atA = await scroller(A);
  atA.scrollTop = 300;
  fireEvent.scroll(atA);
  // Recorded only once A's visit settled: `ready` turned true.
  expect(st().listScroll[tab]).toBe(300);

  openRepo(B);
  const atB = await scroller(B);
  await waitFor(() => expect(atB.scrollTop).toBe(0));
  atB.scrollTop = 20;
  fireEvent.scroll(atB);
  expect(st().listScroll[tab]).toBe(20);

  beforeReturn();
  openRepo(A);
  return { atA, atB };
}

async function ticks(n = 10) {
  for (let i = 0; i < n; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
}

const viewportOf = (node: Element) => {
  const viewport = node.closest<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  if (!viewport) throw new Error("no scroll-area viewport");
  return viewport;
};

describe("the Findings list keeps its scroll per tab", () => {
  function alert(repo: string, n: number): DependabotAlertOut {
    return {
      number: n,
      state: "open",
      packageName: "left-pad",
      ecosystem: "npm",
      manifestPath: "package.json",
      scope: null,
      severity: "high",
      summary: `${repo} alert ${n}`,
      description: "",
      ghsaId: `GHSA-${n}`,
      cveId: null,
      cvssScore: null,
      vulnerableVersionRange: null,
      firstPatchedVersion: null,
      htmlUrl: `https://github.com/owner/repo/security/dependabot/${n}`,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      relationship: null,
      cvss: [],
      references: [],
      cwes: [],
    };
  }
  const page = (repo: string): DependabotAlertsOut => ({
    availability: "available",
    detail: null,
    alerts: Array.from({ length: 40 }, (_, i) => alert(repo, i + 1)),
    truncated: false,
  });
  const OFF = { availability: "notEnabled", detail: null, truncated: false };

  // Per repository: whether A's Dependabot read fails.
  let alertsFail = new Set<string>();
  beforeEach(() => {
    alertsFail = new Set();
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      const repo = (args as { repoPath?: string; repo?: string }).repoPath;
      switch (cmd) {
        case "gh_dependabot_alerts":
          if (repo !== undefined && alertsFail.has(repo))
            throw new Error("HTTP 502: bad gateway");
          return page(repo ?? "?");
        case "gh_code_scanning_alerts":
        case "gh_secret_scanning_alerts":
          return { ...OFF, alerts: [] };
        case "gh_repo_advisories":
          return { ...OFF, advisories: [] };
        default:
          return backend(cmd);
      }
    });
  });

  const rowsOf = async (repo: string) =>
    viewportOf(await screen.findByText(`${repo} alert 1`));
  const renderFindings = () =>
    renderLive((repo) => <FindingsPanel repoPath={repo} active />);
  /** Forgets A's reads, so the return reads them again. */
  const forgetA = (client: QueryClient) => () =>
    client.removeQueries({ queryKey: ["repo", A] });

  it("a return with rows drawn lands A's offset on the viewport", async () => {
    renderFindings();
    await scrollAwayAndBack("findings", rowsOf);
    const viewport = await rowsOf(A);
    await waitFor(() => expect(viewport.scrollTop).toBe(300));
    expect(st().listScroll.findings).toBe(300);
  });

  it("no restore while the forge probe is pending, then one once it answers", async () => {
    const client = renderFindings();
    const probe = deferred<ForgeStatus>();
    const { atB } = await scrollAwayAndBack("findings", rowsOf, () => {
      forgetA(client)();
      vi.mocked(forgeStatus).mockImplementation(async (repo) =>
        repo === A ? probe.promise : status(),
      );
    });
    await ticks();
    expect(screen.queryByText(`${A} alert 1`)).toBeNull();
    // The node stays where the DOM puts it: B's offset.
    expect(atB.isConnected).toBe(true);
    expect(atB.scrollTop).toBe(20);

    await act(async () => probe.resolve(status()));
    const viewport = await rowsOf(A);
    await waitFor(() => expect(viewport.scrollTop).toBe(300));
    expect(st().listScroll.findings).toBe(300);
  });

  it("a return whose probe answers not ready restores on that arm", async () => {
    const client = renderFindings();
    await scrollAwayAndBack("findings", rowsOf, () => {
      forgetA(client)();
      vi.mocked(forgeStatus).mockImplementation(async (repo) =>
        status(repo !== A),
      );
    });
    await waitFor(() => expect(screen.queryByText(`${A} alert 1`)).toBeNull());
    await waitFor(() => {
      const ports = document.querySelectorAll<HTMLElement>(
        '[data-slot="scroll-area-viewport"]',
      );
      expect(ports).toHaveLength(1);
      expect(ports[0].scrollTop).toBe(300);
    });
    expect(st().listScroll.findings).toBe(300);
  });

  it("recorded limit: a GitHub pane on its error arm holds the restore", async () => {
    const client = renderFindings();
    const { atB } = await scrollAwayAndBack("findings", rowsOf, () => {
      forgetA(client)();
      alertsFail.add(A);
    });
    await waitFor(() =>
      expect(vi.mocked(invoke).mock.calls).toContainEqual([
        "gh_dependabot_alerts",
        expect.objectContaining({ repoPath: A }),
      ]),
    );
    // The Dependabot section's error arm, with its Retry.
    await screen.findByRole("button", { name: /Retry/ });
    await ticks();
    expect(screen.queryByText(`${A} alert 1`)).toBeNull();
    expect(atB.isConnected).toBe(true);
    expect(atB.scrollTop).toBe(20);
  });
});

describe("the Actions list keeps its scroll per tab", () => {
  const run = (repo: string, n: number) => ({
    id: n,
    number: n,
    displayTitle: `${repo} run ${n}`,
    status: "completed",
    conclusion: "success",
    workflowName: "CI",
    headBranch: "main",
    event: "push",
    createdAt: "2026-01-01T00:00:00Z",
    startedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    url: `https://github.com/owner/repo/actions/runs/${n}`,
    headSha: "a".repeat(40),
    workflowDatabaseId: 1,
    actor: null,
  });
  const page = (repo: string) => ({
    runs: Array.from({ length: 40 }, (_, i) => run(repo, i + 1)),
    totalCount: 40,
    hasMore: false,
  });
  // A's run page under the event facet, answered when the case says.
  let facetPage = deferred<unknown>();
  beforeEach(() => {
    facetPage = deferred<unknown>();
    vi.mocked(forgeStatus).mockResolvedValue({
      ...status(),
      implemented: { ci: true } as ForgeImplemented,
    });
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      const a = args as {
        repoPath?: string;
        filters?: { event?: string } | null;
      };
      switch (cmd) {
        case "forge_ci_run_page":
          return a.filters?.event ? facetPage.promise : page(a.repoPath ?? "?");
        case "gh_workflow_list":
          return [];
        default:
          return backend(cmd);
      }
    });
  });

  const rowsOf = async (repo: string) =>
    viewportOf(await screen.findByText(`${repo} run 1`));
  const renderActions = () =>
    renderLive((repo) => <ActionsPanel repoPath={repo} active />);

  it("a return with runs drawn lands A's offset on the viewport", async () => {
    renderActions();
    const { atA } = await scrollAwayAndBack("actions", rowsOf);
    const viewport = await rowsOf(A);
    expect(viewport).toBe(atA);
    await waitFor(() => expect(viewport.scrollTop).toBe(300));
    expect(st().listScroll.actions).toBe(300);
  });

  // A placeholder is another facet's rows of the same repository, so the return
  // holds its probe while the facet changes over A's cached runs.
  it("no restore while placeholder rows show, then one once A's answer lands", async () => {
    const client = renderActions();
    const probe = deferred<ForgeStatus>();
    const { atB } = await scrollAwayAndBack("actions", rowsOf, () => {
      client.removeQueries({ queryKey: ["repo", A, "forge-status"] });
      vi.mocked(forgeStatus).mockImplementation(async (repo) =>
        repo === A
          ? probe.promise
          : { ...status(), implemented: { ci: true } as ForgeImplemented },
      );
    });
    act(() =>
      st().setListFilter(A, "actionsFacets", { event: "workflow_dispatch" }),
    );
    await act(async () =>
      probe.resolve({
        ...status(),
        implemented: { ci: true } as ForgeImplemented,
      }),
    );
    // A's facet-free rows, as the facet's placeholder: no restore lands on them.
    await screen.findByText(`${A} run 1`);
    await ticks();
    expect(atB.isConnected).toBe(true);
    expect(atB.scrollTop).not.toBe(300);

    await act(async () => facetPage.resolve(page(A)));
    await waitFor(() => expect(atB.scrollTop).toBe(300));
    expect(st().listScroll.actions).toBe(300);
  });
});

describe("the Compare list keeps its scroll per tab", () => {
  const commit = (repo: string, i: number) => ({
    hash: `${i}`.padStart(40, "0"),
    subject: `${repo} commit ${i}`,
    author: "Ada",
    authorEmail: "",
    date: "2026-01-01T00:00:00Z",
    committerDate: "2026-01-01T00:00:00Z",
    tags: [],
    isMerge: false,
  });
  beforeEach(() => {
    // The picker's branch reads: the current branch and the one compared.
    const branch = (name: string) => ({
      name,
      isCurrent: name === "main",
      upstream: null,
      lastCommitDate: "2026-01-01T00:00:00Z",
      archived: false,
      upstreamAhead: 0,
      upstreamBehind: 0,
      upstreamGone: false,
    });
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "git_remote_branches") return [];
      if (cmd === "git_branches") return [branch("main"), branch("feature")];
      return backend(cmd);
    });
    for (const repo of [A, B])
      comparisons.set(repo, {
        ahead: Array.from({ length: 40 }, (_, i) => commit(repo, i + 1)),
        behind: [],
      });
  });

  // Each visit picks the branch to compare, as the user does.
  const rowsOf = async (repo: string) => {
    if (st().compareBranch === null)
      act(() => useUiStore.setState({ compareBranch: "feature" }));
    return viewportOf(await screen.findByText(`${repo} commit 1`));
  };

  it("a return with commits drawn lands A's offset on the viewport", async () => {
    renderLive((repo) => <ComparePanel repoPath={repo} />);
    await scrollAwayAndBack("compare", rowsOf);
    const viewport = await rowsOf(A);
    await waitFor(() => expect(viewport.scrollTop).toBe(300));
    expect(st().listScroll.compare).toBe(300);
  });
});

describe("the Discussions list keeps its scroll per tab", () => {
  const discussions = (repo: string): DiscussionInfo[] =>
    Array.from({ length: 40 }, (_, i) => ({
      number: i + 1,
      title: `${repo} discussion ${i + 1}`,
      url: `https://github.com/owner/repo/discussions/${i + 1}`,
      createdAt: "2026-01-01T00:00:00Z",
      isAnswered: false,
      closed: false,
      stateReason: null,
      categoryName: "General",
      categoryEmoji: "",
      author: "me",
      commentCount: 0,
      upvoteCount: 0,
      labels: [],
    }));
  beforeEach(() => {
    vi.mocked(ghDiscussionCategories).mockResolvedValue({
      repoId: "R_1",
      hasDiscussionsEnabled: true,
      categories: [],
    });
    vi.mocked(ghDiscussionList).mockImplementation(async (repo) =>
      discussions(repo),
    );
  });

  const rowsOf = async (repo: string) =>
    viewportOf(await screen.findByText(`${repo} discussion 1`));

  it("a return with rows drawn lands A's offset on the viewport", async () => {
    renderLive((repo) => <DiscussionsPanel repoPath={repo} />);
    const { atA } = await scrollAwayAndBack("discussions", rowsOf);
    const viewport = await rowsOf(A);
    expect(viewport).toBe(atA);
    await waitFor(() => expect(viewport.scrollTop).toBe(300));
    expect(st().listScroll.discussions).toBe(300);
  });

  it("a return whose list is still loading restores only once its rows draw", async () => {
    const client = renderLive((repo) => <DiscussionsPanel repoPath={repo} />);
    const list = deferred<DiscussionInfo[]>();
    const { atB } = await scrollAwayAndBack("discussions", rowsOf, () => {
      client.removeQueries({ queryKey: ["repo", A] });
      vi.mocked(ghDiscussionList).mockImplementation(async (repo) =>
        repo === A ? list.promise : discussions(repo),
      );
    });
    await ticks();
    expect(screen.queryByText(`${A} discussion 1`)).toBeNull();
    expect(atB.isConnected).toBe(true);
    expect(atB.scrollTop).toBe(20);

    await act(async () => list.resolve(discussions(A)));
    const viewport = await rowsOf(A);
    await waitFor(() => expect(viewport.scrollTop).toBe(300));
    expect(st().listScroll.discussions).toBe(300);
  });
});

describe("the Insights sidebar keeps its scroll per tab", () => {
  // The body the panel scrolls: the Overview section's nearest scrolling box.
  const bodyOf = async () => {
    const overview = await screen.findByRole("group", { name: "Overview" });
    const body = overview.closest<HTMLElement>(".overflow-y-auto");
    if (!body) throw new Error("no insights scroll body");
    return body;
  };

  it("a return with content drawn lands A's offset on the scroll body", async () => {
    renderLive((repo) => <InsightsPanel repoPath={repo} active />);
    const { atA } = await scrollAwayAndBack("insights", bodyOf);
    const body = await bodyOf();
    expect(body).toBe(atA);
    await waitFor(() => expect(body.scrollTop).toBe(300));
    expect(st().listScroll.insights).toBe(300);
  });

  it("a return on the skeleton arm writes no offset", async () => {
    renderLive((repo) => <InsightsPanel repoPath={repo} active />);
    const { atA } = await scrollAwayAndBack("insights", bodyOf, () =>
      insightsArm.set(A, "pending"),
    );
    await ticks();
    expect(screen.queryByRole("group", { name: "Overview" })).toBeNull();
    // Every arm renders the same body, which keeps B's offset.
    expect(atA.isConnected).toBe(true);
    expect(atA.scrollTop).toBe(20);
  });
});

describe("the Tasks list keeps its scroll per tab", () => {
  const rows = async () =>
    viewportOf(await screen.findByRole("group", { name: "Tasks" }));

  it("a return lands A's offset on the list's viewport", async () => {
    renderLive(() => <TasksPanel />);
    const { atA } = await scrollAwayAndBack("tasks", rows);
    const viewport = await rows();
    expect(viewport).toBe(atA);
    await waitFor(() => expect(viewport.scrollTop).toBe(300));
    expect(st().listScroll.tasks).toBe(300);
  });
});

describe("the agent session list keeps its scroll per tab", () => {
  const session = (id: string, repoPath: string) =>
    ({
      id,
      repoPath,
      worktreePath: `${repoPath}/.wt/${id}`,
      branch: `gd/session/${id}`,
      base: "base0",
      headHash: "head0",
      claudeSessionId: id,
      model: "",
      effort: "",
      isolation: "worktree",
      agent: "claude",
      kept: false,
      turns: [],
    }) as unknown as AgentSession;
  beforeEach(() =>
    useSessionsStore.setState({
      sessions: [
        ...Array.from({ length: 12 }, (_, i) => session(`a${i + 1}`, A)),
        ...Array.from({ length: 3 }, (_, i) => session(`b${i + 1}`, B)),
      ],
    }),
  );
  afterEach(() => useSessionsStore.setState({ sessions: [] }));

  const listbox = async (repo: string) => {
    const box = await screen.findByRole("listbox", {
      name: "Agent research, plans, and sessions",
    });
    const count = repo === A ? 12 : 3;
    await waitFor(() =>
      expect(box.querySelectorAll('[role="option"]')).toHaveLength(count),
    );
    return box;
  };

  it("a return lands A's offset on the listbox", async () => {
    renderLive((repo) => <SessionList repoPath={repo} />);
    const { atA } = await scrollAwayAndBack("agent", listbox);
    const box = await listbox(A);
    expect(box).toBe(atA);
    await waitFor(() => expect(box.scrollTop).toBe(300));
    expect(st().listScroll.agent).toBe(300);
  });
});
