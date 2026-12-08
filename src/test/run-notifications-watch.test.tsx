import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BranchCiBadge } from "@/features/actions/BranchCiBadge";
import {
  type RunNotifyWatch,
  useBranchOnRemote,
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
  forgePending: false,
  aiEnabled: false,
  automations: undefined as AutomationsConfigV2 | undefined,
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  forgeFeatureReady: () => fake.forgeReady,
  useForgeStatus: () =>
    fake.forgePending
      ? { data: undefined, isPending: true }
      : {
          data: { provider: "github", login: "me" } as ForgeStatus,
          isPending: false,
        },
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
  status: (): RepoStatus => statusOf("feat", ORIGIN_FEAT),
  remoteBranches: (): { name: string }[] => [{ name: "main" }],
  runs: (): WorkflowRun[] => [],
  prPoll: (): unknown[] => [],
  calls: [] as { cmd: string; repoPath: unknown }[],
};

/** A status read as the backend sends it: a live upstream on `upstream.remote`
 *  named `upstream.branch`, or none. A remote name may hold slashes. */
function statusOf(
  branch: string | null,
  upstream: { remote: string; branch: string } | null,
): RepoStatus {
  return {
    branch: {
      name: branch,
      upstream:
        upstream === null ? null : `${upstream.remote}/${upstream.branch}`,
      upstreamGone: false,
      upstreamRemote: upstream?.remote ?? null,
      upstreamBranch: upstream?.branch ?? null,
    },
    entries: [],
  } as unknown as RepoStatus;
}
const ORIGIN_FEAT = { remote: "origin", branch: "feat" };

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
  fake.forgePending = false;
  fake.aiEnabled = false;
  fake.automations = undefined;
  backend.status = () => statusOf("feat", ORIGIN_FEAT);
  // Another branch only: a gate the list keeps closed proves an exact-name match.
  backend.remoteBranches = () => [{ name: "main" }];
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
    backend.status = () => statusOf("feat", ORIGIN_FEAT);
    backend.remoteBranches = () => [{ name: "feat" }];
    renderHook(() => useRunNotifications(FOLDER), {
      wrapper: wrapperFor(newClient()),
    });
    await advance(1_000);
    expect(count("git_remote_branches")).toBe(0);
    expect(count("forge_ci_run_list")).toBe(1);
  });
});

describe("the CI gates over a gone upstream", () => {
  /** The live upstream's read with its remote-tracking branch gone. */
  const goneStatus = (): RepoStatus => {
    const live = statusOf("feat", ORIGIN_FEAT);
    return { ...live, branch: { ...live.branch, upstreamGone: true } };
  };
  /** `feat` tracking a live `origin/main`. */
  const trackingMain = (): RepoStatus =>
    statusOf("feat", { remote: "origin", branch: "main" });
  /** The notifier and the header badge's gate, each under its own cold client so
   *  neither answers from the other's remote-list read. The notifier's gate shows
   *  in its runs reads (it alone reads runs); the badge gate is the result. */
  const mountGates = () => {
    renderHook(() => useRunNotifications(FOLDER), {
      wrapper: wrapperFor(newClient()),
    });
    return renderHook(() => useBranchOnRemote(FOLDER, "feat", true), {
      wrapper: wrapperFor(newClient()),
    });
  };

  it("closes the badge gate and reads no runs while the remote list lacks the branch", async () => {
    backend.status = goneStatus;
    const { result } = mountGates();
    await advance(1_000);
    expect(result.current).toBe(false);
    expect(count("forge_ci_run_list")).toBe(0);
    // Each gate read the list for itself.
    expect(count("git_remote_branches")).toBe(2);
  });

  it("opens both through a same-named branch in the remote list", async () => {
    backend.status = goneStatus;
    backend.remoteBranches = () => [{ name: "feat" }];
    const { result } = mountGates();
    await advance(1_000);
    expect(result.current).toBe(true);
    expect(count("forge_ci_run_list")).toBe(1);
    expect(count("git_remote_branches")).toBe(2);
  });

  it("a live upstream opens both with no remote-list read", async () => {
    const { result } = mountGates();
    await advance(1_000);
    expect(result.current).toBe(true);
    expect(count("git_remote_branches")).toBe(0);
    expect(count("forge_ci_run_list")).toBe(1);
  });

  it("a live upstream on a slash-named remote opens both with no remote-list read", async () => {
    backend.status = () =>
      statusOf("feat", { remote: "team/fork", branch: "feat" });
    const { result } = mountGates();
    await advance(1_000);
    expect(result.current).toBe(true);
    expect(count("git_remote_branches")).toBe(0);
    expect(count("forge_ci_run_list")).toBe(1);
  });

  it("a local upstream keeps both closed and reads no runs", async () => {
    backend.status = () =>
      ({
        branch: {
          name: "feat",
          upstream: "main",
          upstreamGone: false,
          upstreamRemote: null,
          upstreamBranch: null,
        },
        entries: [],
      }) as unknown as RepoStatus;
    const { result } = mountGates();
    await advance(1_000);
    expect(result.current).toBe(false);
    expect(count("forge_ci_run_list")).toBe(0);
  });

  it("another branch's live upstream keeps both closed and reads no runs", async () => {
    backend.status = trackingMain;
    const { result } = mountGates();
    await advance(1_000);
    expect(result.current).toBe(false);
    expect(count("forge_ci_run_list")).toBe(0);
  });

  it("another branch's live upstream opens both through a same-named remote branch", async () => {
    backend.status = trackingMain;
    backend.remoteBranches = () => [{ name: "feat" }];
    const { result } = mountGates();
    await advance(1_000);
    expect(result.current).toBe(true);
    expect(count("git_remote_branches")).toBe(2);
    expect(count("forge_ci_run_list")).toBe(1);
  });

  it("the header badge keeps a cached run in its slot until the forge status answers", async () => {
    backend.runs = () => [run(1, "in_progress")];
    const client = newClient();
    const first = render(<BranchCiBadge repoPath={FOLDER} />, {
      wrapper: wrapperFor(client),
    });
    await advance(1_000);
    expect(screen.getByRole("button")).toBeTruthy();
    first.unmount();
    // The forge status loading again over the cached run: not CI-ready yet.
    fake.forgeReady = false;
    fake.forgePending = true;
    const view = render(<BranchCiBadge repoPath={FOLDER} />, {
      wrapper: wrapperFor(client),
    });
    await advance(1_000);
    expect(screen.queryByRole("button")).toBeNull();
    expect(
      view.container.querySelector(":scope > span[aria-hidden]"),
    ).not.toBeNull();
    fake.forgeReady = true;
    fake.forgePending = false;
    view.rerender(<BranchCiBadge repoPath={FOLDER} />);
    await advance(1_000);
    expect(screen.getByRole("button")).toBeTruthy();
  });

  it("the header badge renders nothing once the forge status settles not CI-ready", async () => {
    backend.runs = () => [run(1, "in_progress")];
    const client = newClient();
    const first = render(<BranchCiBadge repoPath={FOLDER} />, {
      wrapper: wrapperFor(client),
    });
    await advance(1_000);
    expect(screen.getByRole("button")).toBeTruthy();
    first.unmount();
    fake.forgeReady = false;
    fake.forgePending = true;
    const view = render(<BranchCiBadge repoPath={FOLDER} />, {
      wrapper: wrapperFor(client),
    });
    await advance(1_000);
    expect(
      view.container.querySelector(":scope > span[aria-hidden]"),
    ).not.toBeNull();
    // Signed out, or a forge whose CI read isn't built: no badge, no slot.
    fake.forgePending = false;
    view.rerender(<BranchCiBadge repoPath={FOLDER} />);
    await advance(1_000);
    expect(view.container.innerHTML).toBe("");
  });

  it("the header badge leaves once its branch's upstream is gone", async () => {
    backend.runs = () => [run(1, "in_progress")];
    const client = newClient();
    const view = render(<BranchCiBadge repoPath={FOLDER} />, {
      wrapper: wrapperFor(client),
    });
    await advance(1_000);
    expect(screen.getByRole("button").getAttribute("title")).toMatch(/^CI: /);
    backend.status = goneStatus;
    await act(() => client.invalidateQueries());
    await advance(1_000);
    // No button and no reserved slot.
    expect(view.container.innerHTML).toBe("");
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
