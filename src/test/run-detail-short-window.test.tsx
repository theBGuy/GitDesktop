import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { RunDetailView } from "@/features/actions/RunDetailView";
import { RunSlots } from "@/features/actions/run-slots";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
} from "@/lib/detail-column";
import { forgeRepoWriteAccess, forgeStatus } from "@/lib/git/api";
import type { ForgeStatus } from "@/lib/git/types";
import type { RunDetail } from "@/lib/github/actions";
import { openExternalUrl } from "@/lib/open-external-url";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { unmockedCommands } from "./setup";

const fake = vi.hoisted(() => ({
  details: new Map<number, unknown>(),
}));

vi.mock("@/lib/github/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/actions")>()),
  useRunDetail: (_repo: string, runId: number) => fake.details.get(runId),
  useRunFailedLogs: () => ({
    data: undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: () => Promise.resolve(),
  }),
  useRerunJob: () => ({
    mutateAsync: async () => undefined,
    isPending: false,
  }),
  useCancelRun: () => ({
    mutateAsync: async () => undefined,
    isPending: false,
  }),
}));

vi.mock("@/lib/open-external-url", () => ({
  openExternalUrl: vi.fn(async () => true),
}));

// The debug dialog's own content is out of scope; the stub marks where the view
// mounts it.
vi.mock("@/features/actions/DebugJobDialog", () => ({
  DebugJobDialog: () => <div data-testid="debug-dialog" />,
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgeRepoWriteAccess: vi.fn(),
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));
afterEach(() => {
  cleanup();
  fake.details.clear();
});

beforeEach(() => {
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "o/r",
    host: "github.com",
    login: "me",
    capabilities: {},
    implemented: { ci: true, ciDispatch: true, ciRerun: true, ciCancel: true },
  } as unknown as ForgeStatus);
  vi.mocked(forgeRepoWriteAccess).mockResolvedValue({
    canPush: true,
  } as never);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
});

/** A GitHub run waiting for a maintainer's approval. */
const waitingRun = (id: number, title: string): RunDetail => ({
  id,
  number: id,
  displayTitle: title,
  status: "completed",
  conclusion: "action_required",
  workflowName: "CI",
  headBranch: "feat",
  event: "pull_request",
  createdAt: "",
  url: "https://github.com/o/r/actions/runs/1",
  headSha: "abc",
  jobs: [
    {
      id: "7",
      name: "Build",
      status: "completed",
      conclusion: "failure",
      startedAt: "",
      completedAt: "",
      url: "",
      steps: [],
      logRef: "7",
    },
  ],
});

const loaded = (run: RunDetail, isError = false) => ({
  data: run,
  isPending: false,
  isError,
  isPaused: false,
  isFetching: false,
  refetch: () => Promise.resolve(),
});

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

const hasTokens = (el: Element | null, cls: string) =>
  el !== null && cls.split(/\s+/).every((t) => el.classList.contains(t));

/** The element carrying every column token that holds `el`. */
function columnOf(el: Element): HTMLElement {
  let node: Element | null = el;
  while (node && !hasTokens(node, DETAIL_SCROLL_CLASS))
    node = node.parentElement;
  expect(node).not.toBeNull();
  return node as HTMLElement;
}

describe("the run detail view at a short window height", () => {
  it("scrolls notice, header, approval strip and jobs as one column", async () => {
    fake.details.set(1, loaded(waitingRun(1, "Build the thing"), true));
    render(
      <QueryClientProvider client={newClient()}>
        <RunDetailView repoPath="C:/a" runId={1} active />
      </QueryClientProvider>,
    );
    const approve = await screen.findByRole("button", {
      name: "Approve and run",
    });
    const heading = screen.getByRole("heading", { level: 2 });
    const column = columnOf(heading);
    const retry = screen.getByRole("button", { name: /^Retry/ });
    const jobs = screen.getByText("Jobs (1)");
    for (const el of [retry, approve, jobs])
      expect(column).toContainElement(el);
    // The notice leads the column.
    expect(column.firstElementChild).toContainElement(retry);
    const scrollArea = jobs.closest('[data-slot="scroll-area"]');
    expect(
      hasTokens(scrollArea?.parentElement ?? null, DETAIL_BODY_MIN_CLASS),
    ).toBe(true);
    // The footer-like dialog host stays outside the column.
    const debug = screen.getByTestId("debug-dialog");
    expect(column).not.toContainElement(debug);
    expect(debug.parentElement).toBe(column.parentElement);
  });

  it("the loading frame renders the same column and keeps the header node", async () => {
    fake.details.set(1, {
      data: undefined,
      isPending: true,
      isError: false,
      isPaused: false,
      isFetching: true,
      refetch: () => Promise.resolve(),
    });
    const client = newClient();
    client.setQueryData(
      ["repo", "C:/a", "actions", "runs"],
      [{ ...waitingRun(1, "Build the thing"), jobs: undefined }],
    );
    const view = () => (
      <QueryClientProvider client={client}>
        <RunDetailView repoPath="C:/a" runId={1} active />
      </QueryClientProvider>
    );
    const { rerender } = render(view());
    await screen.findByRole("button", { name: "Approve and run" });
    const heading = screen.getByRole("heading", { level: 2 });
    const column = columnOf(heading);
    expect(column.firstElementChild?.nextElementSibling).toContainElement(
      heading,
    );
    expect(hasTokens(column.lastElementChild, DETAIL_BODY_MIN_CLASS)).toBe(
      true,
    );
    fake.details.set(1, loaded(waitingRun(1, "Build the thing")));
    rerender(view());
    await screen.findByText("Jobs (1)");
    expect(screen.getByRole("heading", { level: 2 })).toBe(heading);
    expect(columnOf(heading)).toBe(column);
  });

  it("a hidden and re-shown tab keeps the column node and its scroll", async () => {
    fake.details.set(1, loaded(waitingRun(1, "Build the thing")));
    const client = newClient();
    const view = (active: boolean) => (
      <QueryClientProvider client={client}>
        <TabPanel active={active}>
          <RunDetailView repoPath="C:/a" runId={1} active={active} />
        </TabPanel>
      </QueryClientProvider>
    );
    const { rerender } = render(view(true));
    await screen.findByText("Jobs (1)");
    const column = columnOf(screen.getByText("Jobs (1)"));
    // jsdom lays nothing out, so the column carries its own scroll offset.
    Object.defineProperty(column, "scrollTop", { value: 30, writable: true });
    rerender(view(false));
    await act(async () => undefined);
    rerender(view(true));
    await act(async () => undefined);
    const again = columnOf(screen.getByText("Jobs (1)"));
    expect(again).toBe(column);
    expect(again.scrollTop).toBe(30);
  });

  it("a switch to another run shows a fresh column, so it starts at the top", async () => {
    fake.details.set(1, loaded(waitingRun(1, "First run")));
    fake.details.set(2, loaded(waitingRun(2, "Second run")));
    const client = newClient();
    const view = (runId: number) => (
      <QueryClientProvider client={client}>
        <RunSlots
          runId={runId}
          liveRunId={runId}
          visible
          renderRun={(id) => (
            <RunDetailView repoPath="C:/a" runId={id} active />
          )}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(view(1));
    const first = columnOf(await screen.findByText("First run"));
    Object.defineProperty(first, "scrollTop", { value: 30, writable: true });
    rerender(view(2));
    await waitFor(() => expect(first).not.toBeInTheDocument());
    const second = columnOf(screen.getByText("Second run"));
    expect(second).not.toBe(first);
    expect(second.scrollTop).toBe(0);
  });

  // Control: focus the header button without the landing's guard; red: the
  // repeated Enter isn't prevented, so the browser would press the button.
  it("a held Enter that re-ran a job doesn't open the run in the browser", async () => {
    vi.mocked(openExternalUrl).mockClear();
    fake.details.set(
      1,
      loaded({ ...waitingRun(1, "Broken build"), conclusion: "failure" }),
    );
    render(
      <QueryClientProvider client={newClient()}>
        <RunDetailView repoPath="C:/a" runId={1} active />
      </QueryClientProvider>,
    );
    const rerun = await screen.findByRole("button", {
      name: /^Re-run.*Build/,
    });
    act(() => rerun.focus());
    await userEvent.keyboard("{Enter}");
    const viewOn = screen.getByRole("button", { name: "View on GitHub" });
    await waitFor(() => expect(viewOn).toHaveFocus());
    // A prevented keydown is what cancels the browser's own Enter press.
    expect(fireEvent.keyDown(viewOn, { key: "Enter", repeat: true })).toBe(
      false,
    );
    expect(openExternalUrl).not.toHaveBeenCalled();
    fireEvent.keyUp(viewOn, { key: "Enter" });
    await userEvent.keyboard("{Enter}");
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
  });
});
