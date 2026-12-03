import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { RunDetailView, RunHeader } from "@/features/actions/RunDetailView";
import type { RunRowSeed } from "@/features/actions/run-row-cache";
import { statusLabel } from "@/features/actions/status";
import { forgeStatus } from "@/lib/git/api";
import type { ForgeProvider } from "@/lib/git/types";
import type { RunDetail } from "@/lib/github/actions";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { unmockedCommands } from "./setup";

const fake = vi.hoisted(() => ({
  detail: undefined as unknown,
  cancel: async (_id: number): Promise<void> => undefined,
}));

vi.mock("@/lib/github/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/actions")>()),
  useRunDetail: () => fake.detail,
  useRunFailedLogs: () => ({
    data: undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: () => Promise.resolve(),
  }),
  useCancelRun: () => ({
    mutateAsync: (id: number) => fake.cancel(id),
    isPending: false,
  }),
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));
let successSpy: { mockRestore: () => void } | undefined;

afterEach(() => {
  cleanup();
  successSpy?.mockRestore();
  successSpy = undefined;
});

const done = statusLabel("completed", "success");

/** A run row as its forge's list read builds it: GitLab and Bitbucket name the
 *  pipeline by its trigger (`friendly_source` / `friendly_trigger`). */
const row = (workflowName: string, event: string): RunRowSeed => ({
  id: 1,
  number: 12,
  displayTitle: "Build",
  status: "completed",
  conclusion: "success",
  workflowName,
  headBranch: "feat",
  event,
  createdAt: "",
  url: "",
});

/** The header's meta line for a row under a shown provider. */
function metaLine(
  provider: ForgeProvider | null | undefined,
  run: RunRowSeed,
): string {
  render(
    <RunHeader
      run={run}
      provider={provider}
      noun="pipeline"
      actions={null}
      viewOn={{ remoteLabel: null, disabled: true, reason: "No host" }}
      viewOnRef={createRef()}
    />,
  );
  return screen.getByText(/· #12 · feat ·/).textContent ?? "";
}

describe("the run detail meta line", () => {
  it("GitLab: names the trigger once, through the workflow name", () => {
    expect(
      metaLine("gitlab", row("Merge request", "merge_request_event")),
    ).toBe(`Merge request · #12 · feat · ${done}`);
  });

  it("Bitbucket: names the trigger once, through the workflow name", () => {
    expect(metaLine("bitbucket", row("Push", "push"))).toBe(
      `Push · #12 · feat · ${done}`,
    );
  });

  it("GitHub: keeps gh's raw event after the branch", () => {
    expect(metaLine("github", row("CI", "pull_request"))).toBe(
      `CI · #12 · feat · pull_request · ${done}`,
    );
  });

  it("an unknown or unrecognized host keeps the event, as GitHub does", () => {
    expect(metaLine(undefined, row("CI", "push"))).toBe(
      `CI · #12 · feat · push · ${done}`,
    );
    cleanup();
    expect(metaLine(null, row("CI", "push"))).toBe(
      `CI · #12 · feat · push · ${done}`,
    );
  });

  it("an empty event leaves no empty segment", () => {
    expect(metaLine("github", row("CI", ""))).toBe(`CI · #12 · feat · ${done}`);
  });
});

/** A running Bitbucket pipeline as its detail read returns it: one running
 *  step, which carries no step list. */
const runningPipeline: RunDetail = {
  id: 1,
  number: 12,
  displayTitle: "Build",
  status: "in_progress",
  conclusion: "",
  workflowName: "Push",
  headBranch: "feat",
  event: "push",
  createdAt: "",
  url: "",
  headSha: "abc",
  jobs: [
    {
      id: "7",
      name: "Build step",
      status: "in_progress",
      conclusion: "",
      startedAt: "",
      completedAt: "",
      url: "",
      steps: [],
      logRef: "7",
    },
  ],
};

function renderView(
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  render(
    <QueryClientProvider client={client}>
      <RunDetailView repoPath="C:/a" runId={1} active />
    </QueryClientProvider>,
  );
}

describe("the run detail view under a pending host probe", () => {
  beforeEach(() => {
    // The probe never answers; the repo's recents entry saved Bitbucket.
    vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
    vi.mocked(loadSettings).mockImplementation(async () => ({
      ...structuredClone(DEFAULT_SETTINGS),
      recentRepos: [
        {
          path: "C:/a",
          name: "a",
          lastOpenedAt: "2026-11-01T00:00:00Z",
          provider: "bitbucket",
        },
      ],
    }));
  });

  it("a failed read with nothing loaded names the saved provider's noun", async () => {
    fake.detail = {
      data: undefined,
      isPending: false,
      isError: true,
      isPaused: false,
      isFetching: false,
      refetch: () => Promise.resolve(),
    };
    renderView();
    expect(
      await screen.findByText("Couldn't load this pipeline."),
    ).toBeInTheDocument();
  });

  it("a loaded run's header, steps line and Cancel read as a pipeline", async () => {
    fake.detail = {
      data: runningPipeline,
      isPending: false,
      isError: false,
      isPaused: false,
      isFetching: false,
      refetch: () => Promise.resolve(),
    };
    const success = vi.spyOn(toast, "success").mockReturnValue("t");
    successSpy = success;
    const user = userEvent.setup();
    renderView();
    const cancel = await screen.findByRole("button", {
      name: "Cancel pipeline",
    });
    // The meta line leaves out the trigger the workflow name already names.
    expect(screen.getByText(/· #12 · feat ·/).textContent).toBe(
      `Push · #12 · feat · ${statusLabel("in_progress", "")}`,
    );
    // A pipeline step has no step list, so no placeholder waits for one.
    expect(screen.getByText("Build step")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for steps…")).not.toBeInTheDocument();
    await user.click(cancel);
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith("Cancelling pipeline…"),
    );
  });

  it("the loading frame over a cached row reads as a pipeline", async () => {
    // The detail read is still loading; the frame paints a cached list row.
    fake.detail = {
      data: undefined,
      isPending: true,
      isError: false,
      isPaused: false,
      isFetching: true,
      refetch: () => Promise.resolve(),
    };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(
      ["repo", "C:/a", "actions", "runs"],
      [{ ...runningPipeline, jobs: undefined }],
    );
    renderView(client);
    expect(
      await screen.findByRole("button", { name: "Cancel pipeline" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/· #12 · feat ·/).textContent).toBe(
      `Push · #12 · feat · ${statusLabel("in_progress", "")}`,
    );
  });
});
