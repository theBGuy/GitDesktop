import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { ActionsPanel } from "@/features/actions/ActionsPanel";
import { statusFacetLabel } from "@/features/actions/RunFilterChips";
import { STATUS_FACETS } from "@/features/actions/run-filters";
import { statusLabel } from "@/features/actions/status";
import { forgeRepoWriteAccess, forgeStatus, gitStatus } from "@/lib/git/api";
import { repoStatusOptions } from "@/lib/git/queries";
import type { ForgeStatus, RepoStatus } from "@/lib/git/types";
import type { RunFilters, WorkflowRun } from "@/lib/github/actions";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { ACTIONS } from "@/lib/hotkeys/registry";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { type ListFilters, useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

/** What the fake run read answers for one call: undefined = pending. */
type FakeRead =
  | {
      runs: WorkflowRun[];
      totalCount: number | null;
      hasMore?: boolean;
      placeholder?: boolean;
      paused?: boolean;
      /** The read's fetchNextPage; a fresh spy when absent. */
      more?: () => void;
    }
  | { error: true }
  | undefined;

const fake = vi.hoisted(() => ({
  version: 0,
  listeners: new Set<() => void>(),
  calls: [] as {
    repo: string;
    enabled: boolean;
    filters: Record<string, unknown>;
  }[],
  read: (_repo: string, _filters: Record<string, unknown>): unknown =>
    undefined,
  base: (_repo: string): unknown => undefined,
  workflows: { data: [] as unknown[] | undefined, isPending: false },
  runPages: (..._a: unknown[]): unknown => undefined,
  useWorkflows: (..._a: unknown[]): unknown => undefined,
}));

vi.mock("@/lib/github/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/actions")>()),
  useWorkflowRunPages: (...a: unknown[]) => fake.runPages(...a),
  useWorkflows: (...a: unknown[]) => fake.useWorkflows(...a),
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitStatus: vi.fn(),
  forgeRepoWriteAccess: vi.fn(),
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));

function result(r: FakeRead) {
  if (r === undefined)
    return {
      data: undefined,
      isPending: true,
      isSuccess: false,
      isError: false,
      isPaused: false,
      isFetching: true,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      isPlaceholderData: false,
      hasNextPage: false,
      refetch: vi.fn(),
      fetchNextPage: vi.fn(),
    };
  if ("error" in r)
    return {
      data: undefined,
      isPending: false,
      isSuccess: false,
      isError: true,
      isPaused: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      isPlaceholderData: false,
      hasNextPage: false,
      refetch: vi.fn(),
      fetchNextPage: vi.fn(),
    };
  return {
    data: {
      pages: [{ runs: r.runs, totalCount: r.totalCount, hasMore: !!r.hasMore }],
      pageParams: [1],
    },
    isPending: false,
    isSuccess: true,
    isError: false,
    isPaused: !!r.paused,
    isFetching: !!r.placeholder,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    isPlaceholderData: !!r.placeholder,
    hasNextPage: !!r.hasMore,
    refetch: vi.fn(),
    fetchNextPage: r.more ?? vi.fn(),
  };
}

fake.runPages = function useFakeRunPages(...a: unknown[]) {
  const [repo, enabled, , filters] = a as [
    string,
    boolean,
    boolean,
    RunFilters,
  ];
  useSyncExternalStore(
    (l) => {
      fake.listeners.add(l);
      return () => fake.listeners.delete(l);
    },
    () => fake.version,
  );
  const f = { ...filters } as Record<string, unknown>;
  fake.calls.push({ repo, enabled, filters: f });
  return result((enabled ? fake.read(repo, f) : fake.base(repo)) as FakeRead);
};
fake.useWorkflows = function useFakeWorkflows() {
  useSyncExternalStore(
    (l) => {
      fake.listeners.add(l);
      return () => fake.listeners.delete(l);
    },
    () => fake.version,
  );
  return {
    ...fake.workflows,
    isError: false,
    refetch: vi.fn(),
  };
};

function bump() {
  act(() => {
    fake.version++;
    for (const l of fake.listeners) l();
  });
}

function setRead(read: (repo: string, f: Record<string, unknown>) => FakeRead) {
  fake.read = read;
  bump();
}

/** The filters the panel's live (enabled) read was last called with. */
function lastFilters(repo = REPO) {
  const live = fake.calls.filter((c) => c.enabled && c.repo === repo);
  return live[live.length - 1]?.filters;
}

const REPO = "C:/a";
const OTHER = "C:/b";

function forge(provider: "github" | "gitlab" | "bitbucket"): ForgeStatus {
  return {
    provider,
    installed: true,
    authenticated: true,
    repo: "o/r",
    host: `${provider}.com`,
    login: "me",
    capabilities: {},
    implemented: { ci: true, ciDispatch: true, ciRerun: true, ciCancel: true },
  } as unknown as ForgeStatus;
}

const onBranch = (name: string | null) =>
  ({ branch: { name }, entries: [] }) as unknown as RepoStatus;

let nextId = 1;
function run(over: Partial<WorkflowRun> = {}): WorkflowRun {
  const id = nextId++;
  return {
    id,
    number: id,
    displayTitle: `Run ${id}`,
    status: "completed",
    conclusion: "success",
    workflowName: "CI",
    headBranch: "main",
    event: "push",
    createdAt: "2026-11-01T00:00:00Z",
    startedAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    url: "",
    headSha: "abc",
    workflowDatabaseId: 1,
    actor: { name: "octo", id: "octo" },
    ...over,
  } as WorkflowRun;
}

const rows = (n: number, over: Partial<WorkflowRun> = {}) =>
  Array.from({ length: n }, () => run(over));

let client: QueryClient;

function renderPanel(repo = REPO) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const places = new Map<string, ListFilters>();
  const view = render(
    <QueryClientProvider client={client}>
      <ActionsPanel repoPath={repo} active />
    </QueryClientProvider>,
  );
  return {
    ...view,
    // A tab landing: the departing tab keeps its list filters as its place and
    // the arriving tab's come back with `repoPath`, in one set. The prop moves
    // in the same commit, as RepositoryView passes the store's path.
    switchTo: (next: string) => {
      act(() => {
        const s = useUiStore.getState();
        if (s.repoPath) places.set(s.repoPath, s.listFilters);
        useUiStore.setState({
          repoPath: next,
          repoVisit: s.repoVisit + 1,
          listFilters:
            places.get(next) ?? useUiStore.getInitialState().listFilters,
        });
        view.rerender(
          <QueryClientProvider client={client}>
            <ActionsPanel repoPath={next} active />
          </QueryClientProvider>,
        );
      });
    },
  };
}

/** The funnel; Base UI gives a combobox trigger the combobox role. */
const funnel = () => screen.getByRole("combobox", { name: /^Filter runs/ });
const filterInput = () =>
  screen.getByPlaceholderText(/^Filter by (workflow|event)/);

async function openFilters(user: ReturnType<typeof userEvent.setup>) {
  await user.click(funnel());
  const list = await screen.findByRole("listbox");
  // Its input takes focus a frame after the popup opens; earlier keys miss it.
  await waitFor(() => expect(filterInput()).toHaveFocus());
  return list;
}

async function pickOption(
  user: ReturnType<typeof userEvent.setup>,
  name: string | RegExp,
) {
  await openFilters(user);
  await user.click(await screen.findByRole("option", { name }));
  await user.keyboard("{Escape}");
}

beforeEach(() => {
  useUiStore.setState({
    repoPath: REPO,
    listFilters: useUiStore.getInitialState().listFilters,
  });
  fake.calls.length = 0;
  fake.read = () => ({ runs: rows(40), totalCount: 312, hasMore: true });
  fake.base = () => ({ runs: rows(3), totalCount: 3 });
  fake.workflows = { data: [], isPending: false };
  vi.mocked(forgeStatus).mockResolvedValue(forge("github"));
  vi.mocked(gitStatus).mockResolvedValue(onBranch("main"));
  vi.mocked(forgeRepoWriteAccess).mockResolvedValue({
    canPush: true,
  } as never);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
});

afterEach(() => cleanup());

describe("facets reach the run read", () => {
  it("picking Status Failed calls the hook with { status: 'failure' }", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() => expect(lastFilters()).toEqual({ status: "failure" }));
  });

  it("pressing a checked Status row clears its facet and keeps the popover open", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    await user.click(await screen.findByRole("option", { name: "Failed" }));
    await waitFor(() => expect(lastFilters()).toEqual({ status: "failure" }));
    const row = screen.getByRole("option", { name: "Failed" });
    expect(row).toHaveAttribute("aria-selected", "true");
    await user.click(row);
    await waitFor(() => expect(lastFilters()).toEqual({}));
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Failed" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    expect(filterInput()).toHaveFocus();
    expect(
      screen.queryByRole("button", { name: "Remove filter Status: Failed" }),
    ).not.toBeInTheDocument();
  });

  it("Enter on a checked row toggles its facet off, the row keeping the highlight", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    const row = await screen.findByRole("option", { name: "Failed" });
    // The Event group comes first; step down to the Status row.
    const steps =
      [
        ...screen.getByRole("listbox").querySelectorAll('[role="option"]'),
      ].indexOf(row) + 1;
    expect(steps).toBeGreaterThan(0);
    // One call: each separate user-event call adds its own trailing wait and
    // async-wrapper drain.
    await user.keyboard("{ArrowDown}".repeat(steps));
    expect(row).toHaveAttribute("data-highlighted");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(lastFilters()).toEqual({ status: "failure" }));
    await waitFor(() => expect(row).toHaveAttribute("aria-selected", "true"));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(lastFilters()).toEqual({}));
    expect(row).toHaveAttribute("aria-selected", "false");
    expect(row).toHaveAttribute("data-highlighted");
    expect(filterInput()).toHaveFocus();
    expect(filterInput()).toHaveAttribute("aria-activedescendant", row.id);
  });

  it("This branch on main sends { branch: 'main' } and renders no chip", async () => {
    const user = userEvent.setup();
    renderPanel();
    const toggle = await screen.findByRole("button", { name: "This branch" });
    await waitFor(() =>
      expect(toggle).not.toHaveAttribute("aria-disabled", "true"),
    );
    await user.click(toggle);
    await waitFor(() => expect(lastFilters()).toEqual({ branch: "main" }));
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.queryByRole("group", { name: "Active run filters" }),
    ).not.toBeInTheDocument();
    expect(funnel()).toHaveAccessibleName("Filter runs");
  });

  it("a detached HEAD under a pressed This branch sends no branch", async () => {
    const user = userEvent.setup();
    renderPanel();
    const toggle = await screen.findByRole("button", { name: "This branch" });
    await waitFor(() =>
      expect(toggle).not.toHaveAttribute("aria-disabled", "true"),
    );
    await user.click(toggle);
    await waitFor(() => expect(lastFilters()).toEqual({ branch: "main" }));
    act(() => {
      client.setQueryData(repoStatusOptions(REPO).queryKey, onBranch(null));
    });
    await waitFor(() => expect(lastFilters()).toEqual({}));
    expect(toggle).toHaveAttribute("aria-disabled", "true");
  });

  it("a branch picked by name sends it and leaves This branch unpressed", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    await user.type(filterInput(), "x");
    await user.click(
      await screen.findByRole("option", { name: 'Filter by branch "x"' }),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(lastFilters()).toEqual({ branch: "x" }));
    expect(screen.getByRole("button", { name: "This branch" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(funnel()).toHaveAccessibleName("Filter runs, 1 active");
  });
});

describe("chips", () => {
  it("names each chip's remove button and groups the row", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    const group = await screen.findByRole("group", {
      name: "Active run filters",
    });
    expect(
      within(group).getByRole("button", {
        name: "Remove filter Status: Failed",
      }),
    ).toBeInTheDocument();
  });

  it("an 80-character branch keeps its full value in the remove name", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    const long = `feature/${"x".repeat(72)}`;
    await openFilters(user);
    await user.click(filterInput());
    await user.paste(long);
    await user.click(
      await screen.findByRole("option", { name: `Filter by branch "${long}"` }),
    );
    await user.keyboard("{Escape}");
    expect(
      await screen.findByRole("button", {
        name: `Remove filter Branch: ${long}`,
      }),
    ).toBeInTheDocument();
  });

  async function threeChips(user: ReturnType<typeof userEvent.setup>) {
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "pull_request");
    await pickOption(user, "Failed");
    await openFilters(user);
    await user.type(filterInput(), "dev");
    await user.click(
      await screen.findByRole("option", { name: 'Filter by branch "dev"' }),
    );
    await user.keyboard("{Escape}");
    await screen.findByRole("button", { name: "Remove filter Branch: dev" });
  }

  it("removing the first of three chips lands on the next chip's remove", async () => {
    const user = userEvent.setup();
    await threeChips(user);
    await user.click(
      screen.getByRole("button", { name: "Remove filter Event: pull_request" }),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Remove filter Status: Failed" }),
      ),
    );
  });

  it("removing the last chip lands on the previous chip's remove", async () => {
    const user = userEvent.setup();
    await threeChips(user);
    await user.click(
      screen.getByRole("button", { name: "Remove filter Branch: dev" }),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Remove filter Status: Failed" }),
      ),
    );
  });

  it("removing the only chip lands on the funnel", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await user.click(
      await screen.findByRole("button", {
        name: "Remove filter Status: Failed",
      }),
    );
    await waitFor(() => expect(document.activeElement).toBe(funnel()));
    expect(lastFilters()).toEqual({});
  });

  it("Clear filters in the chips row lands on the funnel", async () => {
    const user = userEvent.setup();
    await threeChips(user);
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(document.activeElement).toBe(funnel()));
    expect(lastFilters()).toEqual({});
  });

  it("the empty arm's Clear filters lands on the funnel", async () => {
    const user = userEvent.setup();
    fake.read = (_r, f) =>
      "status" in f
        ? { runs: [], totalCount: 0 }
        : { runs: rows(2), totalCount: 2 };
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    expect(
      await screen.findByText("No runs match these filters."),
    ).toBeInTheDocument();
    const clears = screen.getAllByRole("button", { name: "Clear filters" });
    await user.click(clears[clears.length - 1]);
    await waitFor(() => expect(document.activeElement).toBe(funnel()));
    expect(document.activeElement).not.toBe(document.body);
  });

  async function oneChipFocusElsewhere(
    user: ReturnType<typeof userEvent.setup>,
  ) {
    const view = renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    const remove = await screen.findByRole("button", {
      name: "Remove filter Status: Failed",
    });
    act(() => searchBox().focus());
    return { view, remove };
  }
  const st = () => useUiStore.getState();
  const searchBox = () => screen.getByPlaceholderText("Filter loaded runs");
  const panelFor = (repo: string) => (
    <QueryClientProvider client={client}>
      <ActionsPanel repoPath={repo} active />
    </QueryClientProvider>
  );

  it("a chip removal batched with a switch to a tab with run filters moves no focus", async () => {
    const user = userEvent.setup();
    const { view, remove } = await oneChipFocusElsewhere(user);
    act(() => {
      remove.click();
      useUiStore.setState({
        repoPath: OTHER,
        repoVisit: st().repoVisit + 1,
        listFilters: {
          ...useUiStore.getInitialState().listFilters,
          actionsFacets: { event: "push" },
        },
      });
      view.rerender(panelFor(OTHER));
    });
    expect(
      screen.getByRole("button", { name: "Remove filter Event: push" }),
    ).toBeInTheDocument();
    expect(document.activeElement).toBe(searchBox());
  });

  it("a chip removal batched with a return the panel never rendered moves no focus", async () => {
    const user = userEvent.setup();
    const { remove } = await oneChipFocusElsewhere(user);
    act(() => {
      remove.click();
      const kept = st().listFilters;
      useUiStore.setState({
        repoPath: OTHER,
        repoVisit: st().repoVisit + 1,
        listFilters: useUiStore.getInitialState().listFilters,
      });
      useUiStore.setState({
        repoPath: REPO,
        repoVisit: st().repoVisit + 1,
        listFilters: kept,
      });
    });
    expect(lastFilters()).toEqual({});
    expect(document.activeElement).toBe(searchBox());
  });

  it("a chip removal the store refuses arms nothing for a later change to spend", async () => {
    const user = userEvent.setup();
    const { remove } = await oneChipFocusElsewhere(user);
    // The store has moved on without a facets change, so the panel's stamped
    // write sets nothing.
    act(() => useUiStore.setState({ repoPath: OTHER }));
    act(() => remove.click());
    expect(st().listFilters.actionsFacets).toEqual({ status: "failure" });
    act(() =>
      useUiStore.setState({
        repoPath: REPO,
        listFilters: {
          ...st().listFilters,
          actionsFacets: { event: "push" },
        },
      }),
    );
    expect(
      screen.getByRole("button", { name: "Remove filter Event: push" }),
    ).toBeInTheDocument();
    expect(document.activeElement).toBe(searchBox());
  });

  it("a repeated removal in the same batch leaves the last real removal's landing", async () => {
    const user = userEvent.setup();
    await threeChips(user);
    const remove = (name: string) =>
      screen.getByRole("button", { name: `Remove filter ${name}` });
    const event = remove("Event: pull_request");
    const status = remove("Status: Failed");
    act(() => {
      event.click();
      status.click();
      event.click();
    });
    expect(lastFilters()).toEqual({ branch: "dev" });
    expect(document.activeElement).toBe(remove("Branch: dev"));
  });

  // The removal's landing waits for a facets change that never commits: the
  // batch ends on the facets it started from.
  async function removedAndRestored(user: ReturnType<typeof userEvent.setup>) {
    const { remove } = await oneChipFocusElsewhere(user);
    act(() => {
      remove.click();
      st().setListFilter(REPO, "actionsFacets", { status: "failure" });
    });
    expect(
      screen.getByRole("button", { name: "Remove filter Status: Failed" }),
    ).toBeInTheDocument();
    expect(document.activeElement).toBe(searchBox());
  }

  it("a removal undone in the same batch leaves no landing for a later This branch press", async () => {
    const user = userEvent.setup();
    await removedAndRestored(user);
    const toggle = screen.getByRole("button", { name: "This branch" });
    await waitFor(() =>
      expect(toggle).not.toHaveAttribute("aria-disabled", "true"),
    );
    act(() => toggle.click());
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(document.activeElement).toBe(searchBox());
  });

  it("a removal undone in the same batch leaves no landing for a later clear from the popover", async () => {
    const user = userEvent.setup();
    await removedAndRestored(user);
    await openFilters(user);
    await user.click(await screen.findByRole("option", { name: "Failed" }));
    await waitFor(() => expect(lastFilters()).toEqual({}));
    expect(filterInput()).toHaveFocus();
  });
});

describe("providers", () => {
  it("a search matching no loaded row names the provider's noun", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("gitlab"));
    fake.read = () => ({ runs: rows(2, { actor: null }), totalCount: null });
    const user = userEvent.setup();
    renderPanel();
    const search = await screen.findByPlaceholderText(
      "Filter loaded pipelines",
    );
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await user.type(search, "zz-no-such-row");
    expect(
      await screen.findByText("No pipelines match this search."),
    ).toBeInTheDocument();
  });

  it("GitLab: no Workflow group, a note naming GitLab, free-entry actors only", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("gitlab"));
    fake.read = () => ({
      runs: rows(3, { actor: null, event: "merge_request_event" }),
      totalCount: null,
    });
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    expect(
      screen.getByText(
        "Workflow filters aren't available for GitLab pipelines.",
      ),
    ).toBeInTheDocument();
    expect(filterInput()).toHaveAttribute(
      "placeholder",
      "Filter by event, status, branch…",
    );
    for (const name of ["Event", "Status", "Branch"])
      expect(screen.getByRole("group", { name })).toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "Workflow" }),
    ).not.toBeInTheDocument();
    // GitLab's list carries no user, so Actor shows only once a name is typed.
    expect(
      screen.queryByRole("group", { name: "Actor" }),
    ).not.toBeInTheDocument();
    await user.type(filterInput(), "bob");
    const actor = await screen.findByRole("group", { name: "Actor" });
    expect(
      within(actor)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(['Filter by actor "bob"']);
    await user.keyboard("{Escape}");
    expect(
      screen.getByPlaceholderText("Filter loaded pipelines"),
    ).toBeVisible();
    expect(screen.queryByText(/^Workflows/)).not.toBeInTheDocument();
  });

  it("Bitbucket: loaded actors by uuid, no free actor, four fixed events", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("bitbucket"));
    fake.read = () => ({
      runs: rows(2, {
        actor: { name: "Ada Lovelace", id: "{uuid-1}" },
        event: "push",
      }),
      totalCount: 2,
    });
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    const events = screen.getByRole("group", { name: "Event" });
    expect(
      within(events)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Push", "Manual", "Scheduled", "Parent step"]);
    await user.type(filterInput(), "zed");
    expect(
      screen.queryByRole("option", { name: 'Filter by actor "zed"' }),
    ).not.toBeInTheDocument();
    await user.clear(filterInput());
    await user.click(screen.getByRole("option", { name: "Ada Lovelace" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(lastFilters()).toEqual({ actor: "{uuid-1}" }));
    expect(
      screen.getByRole("button", { name: "Remove filter Actor: Ada Lovelace" }),
    ).toBeInTheDocument();
  });

  it("Bitbucket: an event row reads as the run rows do and sends the trigger type", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("bitbucket"));
    // Rows carry lowercased trigger names; the facet values are uppercase.
    fake.read = () => ({ runs: rows(2, { event: "push" }), totalCount: 2 });
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    await user.type(filterInput(), "parent");
    const events = await screen.findByRole("group", { name: "Event" });
    await user.click(
      within(events).getByRole("option", { name: "Parent step" }),
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(lastFilters()).toEqual({ event: "PARENT_STEP" }),
    );
    expect(
      screen.getByRole("button", { name: "Remove filter Event: Parent step" }),
    ).toBeInTheDocument();
  });

  it("GitLab: an event row reads as the pipeline rows do and sends the source", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("gitlab"));
    fake.read = () => ({ runs: rows(2, { actor: null }), totalCount: null });
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Merge request");
    await waitFor(() =>
      expect(lastFilters()).toEqual({ event: "merge_request_event" }),
    );
    expect(
      screen.getByRole("button", {
        name: "Remove filter Event: Merge request",
      }),
    ).toBeInTheDocument();
  });

  it("GitLab: event rows run by use, the unlabelled sources last", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("gitlab"));
    fake.read = () => ({ runs: rows(2, { actor: null }), totalCount: null });
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    const events = screen.getByRole("group", { name: "Event" });
    expect(
      within(events)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([
      "Push",
      "Merge request",
      "Manual",
      "Schedule",
      "Trigger",
      "API",
      "Multi-project",
      "External",
      "External pull request",
      "chat",
      "webide",
      "parent_pipeline",
      "ondemand_dast_scan",
      "ondemand_dast_validation",
      "security_orchestration_policy",
    ]);
  });

  it("GitHub: all five groups", async () => {
    fake.workflows = {
      data: [
        {
          id: 7,
          name: "CI",
          path: ".github/workflows/ci.yml",
          state: "active",
        },
      ],
      isPending: false,
    };
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    for (const name of ["Workflow", "Event", "Status", "Branch", "Actor"])
      expect(screen.getByRole("group", { name })).toBeInTheDocument();
    expect(filterInput()).toHaveAttribute(
      "placeholder",
      "Filter by workflow, status, branch…",
    );
  });

  it("an unknown provider holds the funnel with its reason", async () => {
    vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
    renderPanel();
    expect(funnel()).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByRole("button", { name: "Run workflow…" }),
    ).toBeInTheDocument();
  });
});

describe("count line and paging", () => {
  async function withStatusFacet(
    read: (f: Record<string, unknown>) => FakeRead,
    sent = "failure",
  ) {
    fake.read = (_r, f) => read(f);
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() => expect(lastFilters()).toEqual({ status: sent }));
  }

  it("a GitHub status facet past the window reads 1,000+", async () => {
    await withStatusFacet(() => ({
      runs: rows(40),
      totalCount: 2500,
      hasMore: true,
    }));
    expect(
      await screen.findByRole("button", { name: /Showing 40 of 1,000\+/ }),
    ).toBeInTheDocument();
  });

  it("a workflow-only filter shows the real total", async () => {
    fake.workflows = {
      data: [{ id: 7, name: "CI", path: "ci.yml", state: "active" }],
      isPending: false,
    };
    fake.read = (_r, f) =>
      "workflowId" in f
        ? { runs: rows(40), totalCount: 4159, hasMore: true }
        : { runs: rows(40), totalCount: 9000, hasMore: true };
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "CI");
    await waitFor(() => expect(lastFilters()).toEqual({ workflowId: 7 }));
    expect(
      await screen.findByRole("button", { name: /Showing 40 of 4,159$/ }),
    ).toBeInTheDocument();
  });

  it("GitLab under a status facet shows no total", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("gitlab"));
    await withStatusFacet(
      () => ({
        runs: rows(40, { actor: null }),
        totalCount: null,
        hasMore: true,
      }),
      "failed",
    );
    const more = await screen.findByRole("button", { name: /^Load more/ });
    expect(more.textContent).not.toMatch(/ of /);
  });

  it("holds Load more and marks the list busy while the rows are a placeholder", async () => {
    await withStatusFacet(() => ({
      runs: rows(40),
      totalCount: 312,
      hasMore: true,
      placeholder: true,
    }));
    const more = await screen.findByRole("button", { name: "Loading…" });
    expect(more).toHaveAttribute("aria-disabled", "true");
    expect(more.closest('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByText(/Showing/)).not.toBeInTheDocument();
  });

  it("a held Enter on Load more loads one page; a fresh press loads the next", async () => {
    const more = vi.fn();
    await withStatusFacet(() => ({
      runs: rows(40),
      totalCount: 312,
      hasMore: true,
      more,
    }));
    const button = await screen.findByRole("button", { name: /^Load more/ });
    button.focus();
    // The fake read never goes busy, so each repeat reaches an enabled button,
    // as one does once a page lands under a held key.
    const user = userEvent.setup();
    await user.keyboard("{Enter>3}");
    expect(more).toHaveBeenCalledTimes(1);
    await user.keyboard("{Enter}");
    expect(more).toHaveBeenCalledTimes(2);
  });

  it("a placeholder holding no rows shows skeletons under the busy region", async () => {
    await withStatusFacet(() => ({
      runs: [],
      totalCount: 0,
      placeholder: true,
    }));
    // The skeleton's own status sits outside its aria-busy box, so the busy
    // ancestor found here is the list region.
    const skeleton = await waitFor(() => {
      const found = screen
        .getAllByRole("status")
        .find((el) => /Loading workflow runs/.test(el.textContent ?? ""));
      expect(found).toBeDefined();
      return found as HTMLElement;
    });
    expect(skeleton.closest('[aria-busy="true"]')).not.toBeNull();
    expect(
      screen.queryByText("No runs match these filters."),
    ).not.toBeInTheDocument();
  });
});

describe("the facet announcement", () => {
  const announcement = () => screen.getByTestId("run-facet-announcement");

  it("announces the settled total once, never on a poll", async () => {
    let settled = false;
    fake.read = (_r, f) =>
      "status" in f
        ? settled
          ? { runs: rows(40), totalCount: 312, hasMore: true }
          : { runs: rows(40), totalCount: 9, hasMore: true, placeholder: true }
        : { runs: rows(40), totalCount: 9, hasMore: true };
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    expect(announcement()).toHaveTextContent("");
    settled = true;
    bump();
    await waitFor(() => expect(announcement()).toHaveTextContent("312 runs"));
    setRead(() => ({ runs: rows(40), totalCount: 400, hasMore: true }));
    expect(announcement()).toHaveTextContent("312 runs");
  });

  it("says 40+ on GitLab, where no total is reported", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("gitlab"));
    fake.read = () => ({
      runs: rows(40, { actor: null }),
      totalCount: null,
      hasMore: true,
    });
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() =>
      expect(announcement()).toHaveTextContent("40+ pipelines"),
    );
  });

  it("says no runs match when the filters leave nothing", async () => {
    fake.read = (_r, f) =>
      "status" in f
        ? { runs: [], totalCount: 0 }
        : { runs: rows(2), totalCount: 2 };
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() =>
      expect(announcement()).toHaveTextContent("No runs match these filters"),
    );
  });

  it("says 1 run in the singular", async () => {
    fake.read = (_r, f) =>
      "status" in f
        ? { runs: rows(1), totalCount: 1 }
        : { runs: rows(2), totalCount: 2 };
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() => expect(announcement()).toHaveTextContent(/^1 run$/));
  });

  it("says 1 pipeline in the singular on GitLab", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("gitlab"));
    fake.read = () => ({ runs: rows(1, { actor: null }), totalCount: null });
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() =>
      expect(announcement()).toHaveTextContent(/^1 pipeline$/),
    );
  });

  it("localizes a large total", async () => {
    fake.workflows = {
      data: [{ id: 7, name: "CI", path: "ci.yml", state: "active" }],
      isPending: false,
    };
    fake.read = (_r, f) =>
      "workflowId" in f
        ? { runs: rows(40), totalCount: 1234, hasMore: true }
        : { runs: rows(40), totalCount: 9000, hasMore: true };
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "CI");
    await waitFor(() =>
      expect(announcement()).toHaveTextContent(/^1,234 runs$/),
    );
  });

  it("a failed read replaces the last count with the failure", async () => {
    let fail = false;
    fake.read = () =>
      fail ? { error: true } : { runs: rows(40), totalCount: 312 };
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() => expect(announcement()).toHaveTextContent("312 runs"));
    fail = true;
    await pickOption(user, "Cancelled");
    await waitFor(() =>
      expect(announcement()).toHaveTextContent(
        /^Couldn't load workflow runs with these filters$/,
      ),
    );
  });

  it("a repo switch with facets set announces nothing and lands the other tab's empty facets", async () => {
    const user = userEvent.setup();
    const view = renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() => expect(announcement()).toHaveTextContent("312 runs"));
    fake.read = () => ({ runs: rows(5), totalCount: 5 });
    view.switchTo(OTHER);
    await waitFor(() => expect(lastFilters(OTHER)).toEqual({}));
    expect(
      screen.queryByRole("group", { name: "Active run filters" }),
    ).not.toBeInTheDocument();
    expect(announcement()).toHaveTextContent("312 runs");
    view.switchTo(REPO);
    expect(
      await screen.findByRole("button", {
        name: "Remove filter Status: Failed",
      }),
    ).toBeInTheDocument();
    expect(lastFilters(REPO)).toEqual({ status: "failure" });
  });

  // The list keeps its scroll in the repository view alone.
  function inRepoView() {
    __resetListScrollForTests();
    useUiStore.setState({ view: "repo", listScroll: {} });
    onTestFinished(() =>
      act(() => {
        const { view, listScroll } = useUiStore.getInitialState();
        useUiStore.setState({ view, listScroll });
      }),
    );
  }

  // jsdom lays nothing out, so a write to the list's scrollTop is recorded
  // rather than read back.
  function watchScroll() {
    const viewport = document.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    expect(viewport).not.toBeNull();
    const writes: number[] = [];
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => 40,
      set: (v: number) => writes.push(v),
    });
    return writes;
  }

  // Away and back in one batch, the panel's path held: a panel hidden under
  // Activity may never render the other repository, only the store's repoVisit.
  function awayAndBack(back: ListFilters) {
    act(() => {
      const s = useUiStore.getState();
      useUiStore.setState({
        repoPath: OTHER,
        repoVisit: s.repoVisit + 1,
        listFilters: useUiStore.getInitialState().listFilters,
      });
      useUiStore.setState({
        repoPath: REPO,
        repoVisit: s.repoVisit + 2,
        listFilters: back,
      });
    });
  }

  it("a return the panel never rendered, landing without the facets, restores the scroll alone and announces nothing", async () => {
    inRepoView();
    let settle = false;
    fake.read = (_r, f) =>
      "status" in f
        ? { runs: rows(40), totalCount: 312, hasMore: true }
        : { runs: rows(5), totalCount: 5, placeholder: !settle };
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() => expect(announcement()).toHaveTextContent("312 runs"));
    const first = announcement().firstElementChild;
    const writes = watchScroll();
    act(() => useUiStore.setState({ listScroll: { actions: 40 } }));

    awayAndBack(useUiStore.getInitialState().listFilters);
    await waitFor(() => expect(lastFilters()).toEqual({}));
    expect(writes).toEqual([]);
    // The settle and its effects land inside bump's act.
    settle = true;
    bump();
    expect(writes).toEqual([40]);
    expect(announcement()).toHaveTextContent("312 runs");
    expect(announcement().firstElementChild).toBe(first);
  });

  it("after a return that kept the facets, the user's next facet change still scrolls and announces", async () => {
    inRepoView();
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Failed");
    await waitFor(() => expect(announcement()).toHaveTextContent("312 runs"));
    const first = announcement().firstElementChild;

    awayAndBack(useUiStore.getState().listFilters);
    const writes = watchScroll();
    await pickOption(user, "Cancelled");
    await waitFor(() =>
      expect(lastFilters()).not.toEqual({ status: "failure" }),
    );
    await waitFor(() =>
      expect(announcement().firstElementChild).not.toBe(first),
    );
    expect(writes).toEqual([0]);
  });
});

const savedBitbucket = async () => ({
  ...structuredClone(DEFAULT_SETTINGS),
  recentRepos: [
    {
      path: REPO,
      name: "a",
      lastOpenedAt: "2026-11-01T00:00:00Z",
      provider: "bitbucket",
    },
  ],
});

describe("a pending host probe with a saved provider", () => {
  it("a kept Bitbucket event chip reads by the saved provider", async () => {
    vi.mocked(loadSettings).mockImplementation(savedBitbucket);
    vi.mocked(forgeStatus).mockResolvedValue(forge("bitbucket"));
    fake.read = () => ({ runs: rows(2), totalCount: 2 });
    const user = userEvent.setup();
    const view = renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Parent step");
    await screen.findByRole("button", {
      name: "Remove filter Event: Parent step",
    });
    view.switchTo(OTHER);
    // The cached status was collected; the probe now never answers.
    client.removeQueries({ queryKey: ["repo", REPO, "forge-status"] });
    vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
    view.switchTo(REPO);
    await waitFor(() =>
      expect(funnel()).toHaveAttribute("aria-disabled", "true"),
    );
    expect(
      await screen.findByRole("button", {
        name: "Remove filter Event: Parent step",
      }),
    ).toBeInTheDocument();
  });

  it("names the saved provider's noun in the panel's copy", async () => {
    vi.mocked(loadSettings).mockImplementation(savedBitbucket);
    vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
    renderPanel();
    expect(
      await screen.findByPlaceholderText("Filter loaded pipelines"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Run pipeline…" }),
    ).toBeInTheDocument();
    // The probe arm's skeleton names the list.
    expect(screen.getByText("Loading pipelines…")).toBeInTheDocument();
    // Gates keep the raw probe: the funnel stays held.
    expect(funnel()).toHaveAttribute("aria-disabled", "true");
  });

  it("announces a chip removal's count in the saved provider's noun", async () => {
    vi.mocked(loadSettings).mockImplementation(savedBitbucket);
    vi.mocked(forgeStatus).mockResolvedValue(forge("bitbucket"));
    fake.read = () => ({ runs: rows(2), totalCount: 2 });
    const user = userEvent.setup();
    const view = renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await pickOption(user, "Parent step");
    view.switchTo(OTHER);
    // The cached status was collected; the probe now never answers. The
    // facet-free read still holds its cached rows (the fake's disabled arm).
    client.removeQueries({ queryKey: ["repo", REPO, "forge-status"] });
    vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
    view.switchTo(REPO);
    await user.click(
      await screen.findByRole("button", {
        name: "Remove filter Event: Parent step",
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("run-facet-announcement")).toHaveTextContent(
        "3 pipelines",
      ),
    );
  });
});

describe("popover search matches a row's label or its value", () => {
  async function openOn(
    provider: "gitlab" | "bitbucket",
    user: ReturnType<typeof userEvent.setup>,
  ) {
    vi.mocked(forgeStatus).mockResolvedValue(forge(provider));
    fake.read = () => ({
      runs: rows(2, {
        actor: { name: "Ada Lovelace", id: "{uuid-1}" },
        event: "push",
      }),
      totalCount: 2,
    });
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
  }

  /** The options shown after typing `query` into the popover's input. */
  async function optionsFor(
    user: ReturnType<typeof userEvent.setup>,
    query: string,
  ) {
    await user.clear(filterInput());
    await user.type(filterInput(), query);
    return screen.queryAllByRole("option").map((o) => o.textContent);
  }

  // Base UI's collator ignores case and punctuation, so a code that differs
  // from its label only there (PARENT_STEP, waiting_for_callback) matches the
  // label alone; these queries each match through one arm only.
  it("GitLab: an event or status code finds its row through its value", async () => {
    const user = userEvent.setup();
    await openOn("gitlab", user);
    expect(await optionsFor(user, "web")).toContain("Manual");
    expect(await optionsFor(user, "pipeline")).toContain("Multi-project");
    expect(await optionsFor(user, "success")).toContain("Succeeded");
    expect(await optionsFor(user, "canceled")).toContain("Cancelled");
  });

  it("GitLab: an event's label still finds its row", async () => {
    const user = userEvent.setup();
    await openOn("gitlab", user);
    expect(await optionsFor(user, "Multi-project")).toContain("Multi-project");
  });

  it("Bitbucket: a trigger code or its label finds the row; an actor's id never does", async () => {
    const user = userEvent.setup();
    await openOn("bitbucket", user);
    expect(await optionsFor(user, "PARENT_STEP")).toContain("Parent step");
    expect(await optionsFor(user, "Parent st")).toContain("Parent step");
    expect(await optionsFor(user, "uuid-1")).not.toContain("Ada Lovelace");
    expect(await optionsFor(user, "Ada")).toContain("Ada Lovelace");
  });
});

describe("status labels", () => {
  it("GitHub statuses read through statusLabel, with requested and pending named", () => {
    const conclusions = new Set([
      "queued",
      "in_progress",
      "waiting",
      "completed",
    ]);
    for (const v of STATUS_FACETS.github) {
      const expected =
        v === "requested"
          ? "Requested"
          : v === "pending"
            ? "Pending"
            : conclusions.has(v)
              ? statusLabel(v, "")
              : statusLabel("completed", v);
      expect(statusFacetLabel("github", v)).toBe(expected);
    }
    expect(statusFacetLabel("gitlab", "waiting_for_resource")).toBe(
      "Waiting for resource",
    );
    expect(statusFacetLabel("bitbucket", "PASSED")).toBe("Passed");
    expect(statusFacetLabel("gitlab", "novel")).toBe("novel");
  });

  it("the popover's Status rows use those labels", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    const group = screen.getByRole("group", { name: "Status" });
    expect(
      within(group)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(STATUS_FACETS.github.map((v) => statusFacetLabel("github", v)));
  });
});

describe("free entry", () => {
  async function typeQuery(text: string) {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    await user.type(filterInput(), text);
    return user;
  }

  it("a branch with a space is refused by reason, with no free row", async () => {
    await typeQuery("feature x");
    expect(
      screen.getAllByText("Can't contain spaces or control characters").length,
    ).toBeGreaterThan(0);
    expect(
      screen.queryByRole("option", { name: /^Filter by branch/ }),
    ).not.toBeInTheDocument();
  });

  it("an actor with a space gets the same reason", async () => {
    await typeQuery("bob smith");
    expect(
      screen.queryByRole("option", { name: /^Filter by actor/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getAllByText("Can't contain spaces or control characters"),
    ).toHaveLength(2);
  });

  it("an actor over 200 bytes is refused as too long", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    await user.click(filterInput());
    await user.paste("a".repeat(201));
    expect(
      (await screen.findAllByText("Too long (over 200 bytes)")).length,
    ).toBeGreaterThan(0);
  });

  it("a branch past 200 bytes is still offered; only the actor is capped", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await openFilters(user);
    await user.click(filterInput());
    const long = "b".repeat(210);
    await user.paste(long);
    expect(
      await screen.findByRole("option", { name: `Filter by branch "${long}"` }),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Too long (over 200 bytes)")).toHaveLength(1);
  });

  it("a branch starting with a hyphen is refused, an actor is not", async () => {
    await typeQuery("-x");
    expect(screen.getByText("Can't start with a hyphen")).toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /^Filter by branch/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: 'Filter by actor "-x"' }),
    ).toBeInTheDocument();
  });

  it("a valid branch is offered as a free row", async () => {
    await typeQuery("feature/x");
    expect(
      await screen.findByRole("option", {
        name: 'Filter by branch "feature/x"',
      }),
    ).toBeInTheDocument();
  });
});

describe("palette", () => {
  it("registers the filter and link actions palette-only", () => {
    const expected: [string, string][] = [
      ["filter-runs", "Filter runs…"],
      ["clear-run-filters", "Clear filters"],
      ["toggle-workflows-section", "Show or hide workflows"],
      ["open-actions-github-caches", "Open Actions caches on GitHub"],
      ["open-actions-github-deployments", "Open Deployments on GitHub"],
      ["open-actions-github-attestations", "Open Attestations on GitHub"],
      ["open-actions-github-runners", "Open Runners on GitHub"],
      ["open-actions-github-usage", "Open Actions usage on GitHub"],
      ["open-actions-github-performance", "Open Actions performance on GitHub"],
      ["open-actions-gitlab-pipelines", "Open Pipelines & caches on GitLab"],
      ["open-actions-gitlab-environments", "Open Environments on GitLab"],
      [
        "open-actions-gitlab-ci-settings",
        "Open CI/CD settings (runners) on GitLab",
      ],
      ["open-actions-gitlab-ci-analytics", "Open CI/CD analytics on GitLab"],
      [
        "open-actions-bitbucket-pipelines",
        "Open Pipelines & caches on Bitbucket",
      ],
      ["open-actions-bitbucket-deployments", "Open Deployments on Bitbucket"],
    ];
    for (const [id, label] of expected)
      expect(ACTIONS.find((a) => a.id === id)).toMatchObject({
        label,
        category: "Actions",
        defaultBinding: null,
      });
  });

  it("Clear filters is live only while a facet is set", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(dispatchAction("clear-run-filters")).toBe(false);
    await pickOption(user, "Failed");
    await waitFor(() => expect(lastFilters()).toEqual({ status: "failure" }));
    let ran = false;
    act(() => {
      ran = dispatchAction("clear-run-filters");
    });
    expect(ran).toBe(true);
    await waitFor(() => expect(lastFilters()).toEqual({}));
    await waitFor(() => expect(document.activeElement).toBe(funnel()));
  });

  it("another provider's link action is not live", async () => {
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(dispatchAction("open-actions-gitlab-pipelines")).toBe(false);
  });

  it("Filter runs… opens the popover through the keyboard-activation click", async () => {
    renderPanel();
    await waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    act(() => {
      expect(dispatchAction("filter-runs")).toBe(true);
    });
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
    expect(funnel()).toHaveAttribute("aria-expanded", "true");
  });
});

describe("review fold-in", () => {
  const announcement = () => screen.getByTestId("run-facet-announcement");
  const funnelReady = () =>
    waitFor(() =>
      expect(funnel()).not.toHaveAttribute("aria-disabled", "true"),
    );

  it("an offline facet change keeps the list notice outside the busy region", async () => {
    fake.read = (_r, f) =>
      "status" in f
        ? { runs: rows(5), totalCount: 5, placeholder: true, paused: true }
        : { runs: rows(5), totalCount: 5 };
    const user = userEvent.setup();
    renderPanel();
    await funnelReady();
    await pickOption(user, "Failed");
    const busy = await waitFor(() => {
      const el = document.querySelector('[aria-busy="true"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(busy.querySelector('[role="status"]')).toBeNull();
    const spoken = screen
      .getAllByRole("status")
      .filter((el) => el !== announcement() && el.textContent?.trim());
    expect(spoken.length).toBeGreaterThan(0);
  });

  it("a second settle to the same text is announced afresh", async () => {
    const user = userEvent.setup();
    renderPanel();
    await funnelReady();
    await pickOption(user, "Failed");
    await waitFor(() => expect(announcement()).toHaveTextContent("312 runs"));
    const first = announcement().firstElementChild;
    expect(first).not.toBeNull();
    await user.click(
      screen.getByRole("button", { name: "Remove filter Status: Failed" }),
    );
    await waitFor(() => expect(lastFilters()).toEqual({}));
    await waitFor(() =>
      expect(announcement().firstElementChild).not.toBe(first),
    );
    expect(announcement()).toHaveTextContent("312 runs");
  });

  it("GitLab says pipelines when no pipeline matches", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(forge("gitlab"));
    fake.read = (_r, f) =>
      "status" in f
        ? { runs: [], totalCount: null }
        : { runs: rows(2, { actor: null }), totalCount: null };
    const user = userEvent.setup();
    renderPanel();
    await funnelReady();
    await pickOption(user, "Failed");
    expect(
      await screen.findByText("No pipelines match these filters."),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(announcement()).toHaveTextContent(
        "No pipelines match these filters",
      ),
    );
  });

  it("This branch on a detached HEAD reads as no filter", async () => {
    fake.read = (_r, f) =>
      "branch" in f
        ? { runs: rows(2), totalCount: 2 }
        : { runs: [], totalCount: 0 };
    const user = userEvent.setup();
    renderPanel();
    const toggle = await screen.findByRole("button", { name: "This branch" });
    await waitFor(() =>
      expect(toggle).not.toHaveAttribute("aria-disabled", "true"),
    );
    await user.click(toggle);
    await waitFor(() => expect(lastFilters()).toEqual({ branch: "main" }));
    act(() => {
      client.setQueryData(repoStatusOptions(REPO).queryKey, onBranch(null));
    });
    await waitFor(() => expect(lastFilters()).toEqual({}));
    expect(await screen.findByText("No workflow runs yet")).toBeInTheDocument();
    expect(
      screen.queryByText("No runs match these filters."),
    ).not.toBeInTheDocument();
  });

  it("returning to a repo before its branch is read announces nothing", async () => {
    const user = userEvent.setup();
    const view = renderPanel();
    const toggle = await screen.findByRole("button", { name: "This branch" });
    await waitFor(() =>
      expect(toggle).not.toHaveAttribute("aria-disabled", "true"),
    );
    await user.click(toggle);
    await waitFor(() => expect(announcement()).toHaveTextContent("312 runs"));
    const first = announcement().firstElementChild;
    view.switchTo(OTHER);
    await waitFor(() => expect(lastFilters(OTHER)).toEqual({}));
    let release: ((s: RepoStatus) => void) | undefined;
    vi.mocked(gitStatus).mockImplementation((repo: string) =>
      repo === REPO
        ? new Promise<RepoStatus>((resolve) => {
            release = resolve;
          })
        : Promise.resolve(onBranch("main")),
    );
    act(() => {
      client.removeQueries({ queryKey: repoStatusOptions(REPO).queryKey });
    });
    view.switchTo(REPO);
    await waitFor(() => expect(release).toBeDefined());
    expect(lastFilters(REPO)).toEqual({});
    await act(async () => release?.(onBranch("main")));
    await waitFor(() => expect(lastFilters(REPO)).toEqual({ branch: "main" }));
    expect(announcement().firstElementChild).toBe(first);
  });

  it("each repo keeps its own facets across a switch", async () => {
    const user = userEvent.setup();
    const view = renderPanel();
    await funnelReady();
    await pickOption(user, "Failed");
    await waitFor(() => expect(lastFilters()).toEqual({ status: "failure" }));
    view.switchTo(OTHER);
    await waitFor(() => expect(lastFilters(OTHER)).toEqual({}));
    await funnelReady();
    await pickOption(user, "push");
    await waitFor(() => expect(lastFilters(OTHER)).toEqual({ event: "push" }));
    view.switchTo(REPO);
    expect(
      await screen.findByRole("button", {
        name: "Remove filter Status: Failed",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Remove filter Event: push" }),
    ).not.toBeInTheDocument();
    expect(lastFilters(REPO)).toEqual({ status: "failure" });
    view.switchTo(OTHER);
    expect(
      await screen.findByRole("button", { name: "Remove filter Event: push" }),
    ).toBeInTheDocument();
  });

  it("a read the filters made fail offers Clear filters beside Refresh", async () => {
    fake.read = (_r, f) =>
      "status" in f ? { error: true } : { runs: rows(2), totalCount: 2 };
    const user = userEvent.setup();
    renderPanel();
    await funnelReady();
    await pickOption(user, "Failed");
    // The sr-only announcement says the same; this asks for the visible line.
    expect(
      await screen.findByText(
        /Couldn't load workflow runs with these filters\. Refresh/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Refresh runs" }),
    ).toBeInTheDocument();
    const clears = screen.getAllByRole("button", { name: "Clear filters" });
    await user.click(clears[clears.length - 1]);
    await waitFor(() => expect(lastFilters()).toEqual({}));
    await waitFor(() => expect(document.activeElement).toBe(funnel()));
  });
});
