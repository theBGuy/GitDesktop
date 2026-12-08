import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type RunNotifyWatch,
  useRunNotifications,
} from "@/features/actions/useRunNotifications";
import { usePrNotifications } from "@/features/repository/usePrNotifications";
import type { AutomationsConfigV2 } from "@/lib/automations/types";
import type { ForgeStatus, RepoStatus } from "@/lib/git/types";
import type { WorkflowRun } from "@/lib/github/actions";
import { emitNotification } from "@/lib/notifications/emit";
import { HIDDEN_TAB_CI_POLL_MS } from "@/lib/repo-tabs/watch";
import { getTransport, installTransport } from "@/lib/transport";

const FOLDER = "C:/Repos/demo-wt";
const fake = vi.hoisted(() => ({
  forgeReady: true,
  aiEnabled: false,
  automations: undefined as AutomationsConfigV2 | undefined,
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  forgeFeatureReady: () => fake.forgeReady,
  useForgeStatus: () => ({
    data: { provider: "github", login: "me" } as ForgeStatus,
    isPending: false,
  }),
  useRepoIdentity: () => ({ data: "C:/Repos/demo/.git", isError: false }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { notifications: {}, reviewDraftPrs: false } }),
  useAiEnabled: () => fake.aiEnabled,
}));
vi.mock("@/lib/notifications/queries", () => ({
  useNotificationOverrides: () => ({ data: {}, isError: false }),
  useRepoNotificationOverride: () => undefined,
}));
vi.mock("@/lib/notifications/overrides", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications/overrides")>()),
  anyChannelOn: () => true,
  effectiveChecksScope: () => "mine",
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/lib/automations/queries", () => ({
  useAutomations: () => ({ data: fake.automations }),
}));
vi.mock("@/lib/automations/sync", () => ({
  maybeFireSync: vi.fn(),
  maybeCatchUpMissedOpen: vi.fn(),
}));

/** Backend answers per command; `calls` records every command with its folder. */
const backend = {
  status: (): RepoStatus => statusOf("feat", "origin/feat"),
  remoteBranches: (): { name: string }[] => [],
  runs: (): WorkflowRun[] => [],
  prPoll: (): unknown[] => [],
  calls: [] as { cmd: string; repoPath: unknown }[],
};

function statusOf(branch: string | null, upstream: string | null): RepoStatus {
  return {
    branch: { name: branch, upstream },
    entries: [],
  } as unknown as RepoStatus;
}

function run(id: number, status: string, conclusion = ""): WorkflowRun {
  return {
    id,
    number: id,
    displayTitle: `Run ${id}`,
    status,
    conclusion,
    workflowName: "CI",
    headBranch: "feat",
    event: "push",
    createdAt: new Date(Date.now()).toISOString(),
    startedAt: "",
    updatedAt: "",
    url: "",
    headSha: "abc",
    workflowDatabaseId: 1,
    actor: null,
  };
}

const count = (cmd: string) =>
  backend.calls.filter((c) => c.cmd === cmd).length;

let previous: ReturnType<typeof getTransport>;
beforeEach(() => {
  vi.useFakeTimers();
  fake.forgeReady = true;
  fake.aiEnabled = false;
  fake.automations = undefined;
  backend.status = () => statusOf("feat", "origin/feat");
  backend.remoteBranches = () => [];
  backend.runs = () => [];
  backend.prPoll = () => [];
  backend.calls = [];
  vi.mocked(emitNotification).mockClear();
  previous = getTransport();
  installTransport({
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      backend.calls.push({ cmd, repoPath: args?.repoPath });
      switch (cmd) {
        case "git_status":
          return backend.status();
        case "git_remote_branches":
          return backend.remoteBranches();
        case "forge_ci_run_list":
          return backend.runs();
        case "forge_pr_poll":
          return backend.prPoll();
        default:
          throw new Error(`unmocked command: ${cmd}`);
      }
    },
  } as Parameters<typeof installTransport>[0]);
});
afterEach(() => {
  installTransport(previous);
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

function wrapperFor(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const watchOf = (
  head: RunNotifyWatch["head"],
  pollMs = HIDDEN_TAB_CI_POLL_MS,
): RunNotifyWatch => ({ head, pollMs });

describe("useRunNotifications with a watch", () => {
  it("with a watch the hook reads no status", async () => {
    renderHook(
      () =>
        useRunNotifications(
          FOLDER,
          watchOf({ branch: "feat", upstream: true }),
        ),
      { wrapper: wrapperFor(newClient()) },
    );
    await advance(60_000);
    expect(count("git_status")).toBe(0);
    expect(count("forge_ci_run_list")).toBeGreaterThan(0);
  });

  it("polls the run list at the watch's fixed rate while a run is active", async () => {
    backend.runs = () => [run(1, "in_progress")];
    renderHook(
      () =>
        useRunNotifications(
          FOLDER,
          watchOf({ branch: "feat", upstream: true }),
        ),
      { wrapper: wrapperFor(newClient()) },
    );
    await advance(1_000);
    expect(count("forge_ci_run_list")).toBe(1);
    await advance(8_000);
    expect(count("forge_ci_run_list")).toBe(1);
    await advance(HIDDEN_TAB_CI_POLL_MS - 9_000);
    expect(count("forge_ci_run_list")).toBe(2);
  });

  it("keeps polling while the page is hidden", async () => {
    renderHook(
      () =>
        useRunNotifications(
          FOLDER,
          watchOf({ branch: "feat", upstream: true }),
        ),
      { wrapper: wrapperFor(newClient()) },
    );
    await advance(1_000);
    expect(count("forge_ci_run_list")).toBe(1);
    focusManager.setFocused(false);
    await advance(HIDDEN_TAB_CI_POLL_MS);
    expect(count("forge_ci_run_list")).toBe(2);
  });

  it("announces a run seen active then finished once, on the watch folder", async () => {
    let finished = false;
    backend.runs = () =>
      finished ? [run(7, "completed", "success")] : [run(7, "in_progress")];
    renderHook(
      () =>
        useRunNotifications(
          FOLDER,
          watchOf({ branch: "feat", upstream: true }),
        ),
      { wrapper: wrapperFor(newClient()) },
    );
    await advance(1_000);
    finished = true;
    await advance(HIDDEN_TAB_CI_POLL_MS);
    expect(emitNotification).toHaveBeenCalledTimes(1);
    const [n] = vi.mocked(emitNotification).mock.calls[0];
    expect(n.row.repoPath).toBe(FOLDER);
    expect(n.row.target).toEqual({ type: "run", runId: 7 });
    await advance(HIDDEN_TAB_CI_POLL_MS);
    expect(emitNotification).toHaveBeenCalledTimes(1);
  });

  it("waits for the caller's head before reading runs", async () => {
    renderHook(() => useRunNotifications(FOLDER, watchOf(undefined)), {
      wrapper: wrapperFor(newClient()),
    });
    await advance(60_000);
    expect(count("forge_ci_run_list")).toBe(0);
    expect(count("git_remote_branches")).toBe(0);
    expect(count("git_status")).toBe(0);
  });

  it("reads the remote branch list for a head with no upstream", async () => {
    backend.remoteBranches = () => [{ name: "feat" }];
    renderHook(
      () =>
        useRunNotifications(
          FOLDER,
          watchOf({ branch: "feat", upstream: false }),
        ),
      { wrapper: wrapperFor(newClient()) },
    );
    await advance(1_000);
    expect(count("git_remote_branches")).toBe(1);
    expect(count("forge_ci_run_list")).toBe(1);
    expect(backend.calls.every((c) => c.repoPath === FOLDER)).toBe(true);
  });
});

describe("useRunNotifications without a watch", () => {
  it("keeps the 5 s status poll and the 8 s active-run interval", async () => {
    backend.runs = () => [run(1, "in_progress")];
    renderHook(() => useRunNotifications(FOLDER), {
      wrapper: wrapperFor(newClient()),
    });
    await advance(1_000);
    expect(count("git_status")).toBe(1);
    expect(count("forge_ci_run_list")).toBe(1);
    await advance(4_500);
    expect(count("git_status")).toBe(2);
    await advance(4_000);
    expect(count("forge_ci_run_list")).toBe(2);
  });

  it("reads the remote branch list only for a branch with no upstream", async () => {
    backend.status = () => statusOf("feat", null);
    backend.remoteBranches = () => [{ name: "feat" }];
    renderHook(() => useRunNotifications(FOLDER), {
      wrapper: wrapperFor(newClient()),
    });
    await advance(1_000);
    expect(count("git_remote_branches")).toBe(1);
    expect(count("forge_ci_run_list")).toBe(1);
  });

  it("reads no remote branch list for a branch with an upstream", async () => {
    backend.status = () => statusOf("feat", "origin/feat");
    backend.remoteBranches = () => [{ name: "feat" }];
    renderHook(() => useRunNotifications(FOLDER), {
      wrapper: wrapperFor(newClient()),
    });
    await advance(1_000);
    expect(count("git_remote_branches")).toBe(0);
    expect(count("forge_ci_run_list")).toBe(1);
  });
});

describe("usePrNotifications' return", () => {
  const POLL_KEY = ["repo", FOLDER, "pr-poll"];
  const syncOnly: AutomationsConfigV2 = {
    schemaVersion: 2,
    lifecycles: { "pr-sync": { actions: { general: { enabled: true } } } },
    repos: {},
  };

  it("reports its poll's answer time and its rule flags while enabled", async () => {
    fake.automations = syncOnly;
    fake.aiEnabled = true;
    const client = newClient();
    const { result } = renderHook(() => usePrNotifications(FOLDER), {
      wrapper: wrapperFor(client),
    });
    expect(result.current.polledAt).toBe(0);
    await advance(1_000);
    const answeredAt = client.getQueryState(POLL_KEY)?.dataUpdatedAt ?? 0;
    expect(answeredAt).toBeGreaterThan(0);
    expect(result.current).toEqual({
      polledAt: answeredAt,
      hasPrSync: true,
      hasPrOpen: false,
    });
  });

  it("reports 0 while its poll is disabled, even over a cached answer", async () => {
    fake.automations = syncOnly;
    fake.forgeReady = false;
    const client = newClient();
    client.setQueryData(POLL_KEY, []);
    const { result } = renderHook(() => usePrNotifications(FOLDER), {
      wrapper: wrapperFor(client),
    });
    await advance(61_000);
    expect(count("forge_pr_poll")).toBe(0);
    expect(result.current).toEqual({
      polledAt: 0,
      hasPrSync: true,
      hasPrOpen: false,
    });
  });
});
