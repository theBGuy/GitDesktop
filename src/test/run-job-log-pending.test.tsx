import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RunDetailView } from "@/features/actions/RunDetailView";
import { forgeRepoWriteAccess, forgeStatus } from "@/lib/git/api";
import type { ForgeStatus } from "@/lib/git/types";
import type { RunDetail } from "@/lib/github/actions";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { unmockedCommands } from "./setup";

const fake = vi.hoisted(() => ({
  run: undefined as unknown,
  log: "",
}));

vi.mock("@/lib/github/actions", async (importOriginal) => {
  const read = (data: unknown) => ({
    data,
    isPending: false,
    isError: false,
    isPaused: false,
    isFetching: false,
    refetch: () => Promise.resolve(),
  });
  return {
    ...(await importOriginal<typeof import("@/lib/github/actions")>()),
    useRunDetail: () => read(fake.run),
    useRunFailedLogs: () => read(undefined),
    useJobLogs: () => read(fake.log),
  };
});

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

beforeEach(() => {
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "o/r",
    host: "github.com",
    login: "me",
    capabilities: {},
    implemented: { ci: true },
  } as unknown as ForgeStatus);
  vi.mocked(forgeRepoWriteAccess).mockResolvedValue({
    canPush: true,
  } as never);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
});

async function showLog(log: string) {
  fake.log = log;
  fake.run = {
    id: 1,
    number: 1,
    displayTitle: "Build the thing",
    status: "completed",
    conclusion: "success",
    workflowName: "CI",
    headBranch: "feat",
    event: "push",
    createdAt: "",
    url: "https://github.com/o/r/actions/runs/1",
    headSha: "abc",
    jobs: [
      {
        id: "8",
        name: "Lint",
        status: "completed",
        conclusion: "success",
        startedAt: "",
        completedAt: "",
        url: "",
        steps: [],
      },
    ],
  } satisfies RunDetail;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RunDetailView repoPath="C:/a" runId={1} active />
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByText("Lint"));
  await userEvent.click(screen.getByRole("button", { name: "Show logs" }));
}

const archiving = () => screen.queryByText(/Logs are being archived/);

describe("a finished job's log", () => {
  it.each([
    "job 8 is still in progress; logs will be available when it is complete",
    "run 1 is still in progress; logs will be available when it is complete",
  ])("shows gh's %j as archiving", async (sentence) => {
    await showLog(`${sentence}\n`);
    expect(archiving()).toBeInTheDocument();
    expect(screen.queryByText(/is still in progress/)).toBeNull();
  });

  // Controls: match the words anywhere in a short text; red: all but the Bitbucket
  // row. Match the sentence without its end; red: the last two rows.
  it.each([
    "Error: job 8 is still in progress; logs will be available when it is complete",
    "deploy 12 is still in progress",
    "The report will be available in the artifacts.",
    "Logs for this step are no longer available — Bitbucket expires older pipeline logs.",
    "job 8 is still in progress; logs will be available locally: disk full",
    "job 8 is still in progress; logs will be available when it is complete\nError: disk full",
  ])("shows the short log %j as it is", async (log) => {
    await showLog(`${log}\n`);
    expect(archiving()).toBeNull();
    // getByText reads the page's newline as a space.
    expect(screen.getByText(log.replace("\n", " "))).toBeInTheDocument();
  });
});
