import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RunDetailView } from "@/features/actions/RunDetailView";
import { forgeRepoWriteAccess, forgeStatus } from "@/lib/git/api";
import type { ForgeStatus } from "@/lib/git/types";
import type { RunDetail, RunJob } from "@/lib/github/actions";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { getTransport, installTransport } from "@/lib/transport";
import { unmockedCommands } from "./setup";

const REPO = "C:/a";
const FOLD = "@max-[32rem]/run-jobs:sr-only";

const fake = vi.hoisted(() => ({
  run: undefined as unknown,
}));

vi.mock("@/lib/github/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/actions")>()),
  useRunDetail: () => fake.run,
  useRunFailedLogs: () => ({
    data: undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: () => Promise.resolve(),
  }),
}));

vi.mock("@/features/actions/DebugJobDialog", () => ({
  DebugJobDialog: () => null,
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

const forgeOf = (
  provider: "github" | "gitlab",
  implemented: Record<string, boolean>,
) =>
  ({
    provider,
    installed: true,
    authenticated: true,
    repo: "o/r",
    host: `${provider}.com`,
    login: "me",
    capabilities: {},
    implemented,
  }) as unknown as ForgeStatus;

beforeEach(() => {
  vi.mocked(forgeStatus).mockResolvedValue(
    forgeOf("github", { ci: true, ciRerun: true, ciCancel: true }),
  );
  vi.mocked(forgeRepoWriteAccess).mockResolvedValue({
    canPush: true,
  } as never);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
});

const job = (id: string, name: string, conclusion: string): RunJob => ({
  id,
  name,
  status: "completed",
  conclusion,
  startedAt: "",
  completedAt: "",
  url: "",
  steps: [],
});

const FAILED_JOB = job("7", "Build", "failure");
const PASSED_JOB = job("8", "Lint", "success");

function renderRun(jobs: RunJob[]) {
  const run: RunDetail = {
    id: 1,
    number: 1,
    displayTitle: "Build the thing",
    status: "completed",
    conclusion: "failure",
    workflowName: "CI",
    headBranch: "feat",
    event: "push",
    createdAt: "",
    url: "https://github.com/o/r/actions/runs/1",
    headSha: "abc",
    jobs,
  };
  fake.run = {
    data: run,
    isPending: false,
    isError: false,
    isPaused: false,
    isFetching: false,
    refetch: () => Promise.resolve(),
  };
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RunDetailView repoPath={REPO} runId={1} active />
    </QueryClientProvider>,
  );
}

const findRerun = () =>
  screen.findByRole("button", { name: "Re-run job Build" });
const findDebug = () => screen.findByRole("button", { name: "Debug with AI" });

describe("a run's job rows in a narrow pane", () => {
  // Control: remove the fold token from Debug with AI's span; red: its
  // fold-token assertion.
  it("folds the job row's buttons under one list container", async () => {
    renderRun([FAILED_JOB, PASSED_JOB]);
    const rerun = await findRerun();
    const debug = await findDebug();
    const row = screen.getByText("Build").closest("button")
      ?.parentElement as HTMLElement;
    const passedRow = screen.getByText("Lint").closest("button")
      ?.parentElement as HTMLElement;
    const list = row.closest('[class~="@container/run-jobs"]');
    expect(list).not.toBeNull();
    expect(list).toHaveClass("border");
    for (const r of [row, passedRow]) {
      expect(r).toHaveClass("relative");
      // A row is never its own container.
      expect(r.closest('[class*="@container"]')).toBe(list);
    }
    expect(row).toContainElement(rerun);
    expect(row).toContainElement(debug);
    expect(within(rerun).getByText("Re-run job")).toHaveClass(FOLD);
    expect(within(debug).getByText("Debug with AI")).toHaveClass(FOLD);
    for (const button of [rerun, debug])
      expect(button).toHaveClass("@max-[32rem]/run-jobs:pr-1.5");
    // The passed job has only its disclosure.
    expect(within(passedRow).getAllByRole("button")).toHaveLength(1);
  });

  // Control: delete Debug with AI's `title`; red: its title assertion.
  it("every folded button says what it does on hover", async () => {
    const view = renderRun([FAILED_JOB]);
    expect(await findRerun()).toHaveAttribute(
      "title",
      "Re-run this job and any jobs that depend on it",
    );
    expect(await findDebug()).toHaveAttribute(
      "title",
      "Debug this job with AI",
    );
    view.unmount();

    vi.mocked(forgeStatus).mockResolvedValue(
      forgeOf("gitlab", { ci: true, ciJobPlay: true }),
    );
    renderRun([job("9", "deploy", "action_required")]);
    const play = await screen.findByRole("button", { name: "Run job deploy" });
    expect(play).toHaveAttribute("title", "Run this manual job");
    expect(within(play).getByText("Run job")).toHaveClass(FOLD);
    expect(play.closest(".relative")).toBe(
      screen.getByText("deploy").closest("button")?.parentElement,
    );
  });

  // Control: move the label into the not-spinning branch; red: the label lookup
  // under the spinner.
  it("a spinning re-run keeps its label in the fold span", async () => {
    let settle!: () => void;
    // The app's own mutation runs, since the row reads the mutation cache; only
    // the backend call under it is held.
    const previous = getTransport();
    installTransport({
      ...previous,
      invoke: (cmd: string, args?: Record<string, unknown>) =>
        cmd === "forge_ci_job_rerun"
          ? new Promise<void>((resolve) => {
              settle = resolve;
            })
          : previous.invoke(cmd, args),
    } as Parameters<typeof installTransport>[0]);
    try {
      renderRun([FAILED_JOB]);
      const rerun = await findRerun();
      expect(within(rerun).queryByRole("status")).toBeNull();
      await userEvent.click(rerun);
      const spinner = await within(rerun).findByRole("status");
      expect(spinner).toHaveAttribute("data-icon", "inline-start");
      expect(within(rerun).getByText("Re-run job")).toHaveClass(FOLD);
      expect(rerun).toHaveAccessibleName("Re-run job Build");
      await act(async () => settle());
      // The started re-run retires its offer.
      await waitFor(() => expect(rerun).not.toBeInTheDocument());
    } finally {
      installTransport(previous);
    }
  });

  // Control: remove the name's `onMouseEnter`; red: the clipped title.
  it("a clipped job name gets its full name as hover text", async () => {
    renderRun([FAILED_JOB]);
    const name = await screen.findByText("Build");
    // jsdom lays nothing out, so the node carries its own widths.
    let scrollWidth = 200;
    Object.defineProperty(name, "scrollWidth", { get: () => scrollWidth });
    Object.defineProperty(name, "clientWidth", { get: () => 80 });
    const user = userEvent.setup();
    await user.hover(name);
    expect(name).toHaveAttribute("title", "Build");
    await user.unhover(name);
    scrollWidth = 80;
    await user.hover(name);
    expect(name).not.toHaveAttribute("title");
  });
});
