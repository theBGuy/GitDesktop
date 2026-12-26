// A head seen while the settings aren't the user's, or aren't read yet, counts as fired once
// it reaches the shared dedupe, and would then never be reviewed: so it doesn't reach it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWatchPrHeads } from "@/features/pulls/useWatchPrHeads";
import { usePrNotifications } from "@/features/repository/usePrNotifications";
import { recordAutomationActivity } from "@/lib/automations/history";
import { triggerAutomations } from "@/lib/automations/runner";
import { maybeCatchUpMissedOpen } from "@/lib/automations/sync";
import { forgePrPoll, gitBranchTips } from "@/lib/git/api";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import type { SettingsDoubt } from "@/lib/settings/trust";
import { DOUBTS, settingsIn } from "./fixtures/settings-doubt";

const h = vi.hoisted(() => {
  const on = { actions: { general: { enabled: true } } };
  return {
    rules: {
      schemaVersion: 2,
      lifecycles: { "pr-sync": on, "pr-open": on },
      repos: {},
    },
    local: [] as object[],
  };
});
vi.mock("@/lib/automations/runner", () => ({
  triggerAutomations: vi.fn(),
  cachedPrNoun: () => "pull request",
}));
vi.mock("@/lib/automations/history", async (original) => ({
  ...(await original<object>()),
  recordAutomationActivity: vi.fn(async () => null),
}));
vi.mock("@/lib/automations/store", async (original) => ({
  ...(await original<object>()),
  loadAutomations: async () => h.rules,
  repoAutomationsFor: async () => undefined,
}));
vi.mock("@/lib/automations/queries", async (original) => ({
  ...(await original<object>()),
  useAutomations: () => ({ data: h.rules }),
}));
vi.mock("@/lib/automations/dismissals", async (original) => ({
  ...(await original<object>()),
  getDismissedHeadMap: async () => ({}),
}));
vi.mock("@/lib/pulls/reviews-history", async (original) => ({
  ...(await original<object>()),
  listReviews: async () => [],
}));
vi.mock("@/lib/pulls/queries", () => ({
  useLocalPrs: () => ({ data: h.local }),
}));
vi.mock("@/lib/notifications/queries", async (original) => ({
  ...(await original<object>()),
  useRepoNotificationOverride: () => undefined,
}));
vi.mock("@/lib/git/queries", async (original) => ({
  ...(await original<object>()),
  useForgeStatus: () => ({ data: { provider: "github", login: "me" } }),
  forgeFeatureReady: () => true,
  useRepoIdentity: (path: string) => ({ data: path }),
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<object>()),
  gitBranchTips: vi.fn(),
  forgePrPoll: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<object>()),
  loadSettings: vi.fn(),
}));

let client: QueryClient;
let repo = 0;
/** The dedupe lives as long as the module, so each case has a repository of its own. */
const nextRepo = () => `C:/repos/${++repo}`;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const fired = () =>
  vi
    .mocked(triggerAutomations)
    .mock.calls.map(([event]) => [
      event.kind,
      event.kind === "commit" ? "" : event.headSha,
    ]);
const settle = (settings: AppSettings) =>
  act(async () => {
    vi.mocked(loadSettings).mockResolvedValue(settings);
    client.setQueryData(settingsKeys.settings, settings);
  });
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  client.clear();
  vi.useRealTimers();
});

/** Each doubt, and settings that nobody has read yet. */
const BEFORE: (SettingsDoubt | "not loaded")[] = [...DOUBTS, "not loaded"];
function begin(before: (typeof BEFORE)[number]) {
  if (before === "not loaded")
    vi.mocked(loadSettings).mockReturnValue(new Promise(() => undefined));
  else {
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(before));
    client.setQueryData(settingsKeys.settings, settingsIn(before));
  }
}

describe.each(BEFORE)("while the settings are %s", (before) => {
  it("a local pull request's head waits, then fires once", async () => {
    const path = nextRepo();
    const sha = "a".repeat(40);
    h.local = [{ id: "lp", head: "topic", base: "main", status: "open" }];
    vi.mocked(gitBranchTips).mockResolvedValue({ topic: sha });
    // Tips that an earlier view left in the cache.
    client.setQueryData(["branch-tips", path, ["topic"]], [["topic", sha]]);
    begin(before);
    renderHook(() => useWatchPrHeads(path), { wrapper });
    await tick(11_000);
    expect(triggerAutomations).not.toHaveBeenCalled();
    expect(gitBranchTips).not.toHaveBeenCalled();
    await settle(settingsIn(null));
    await waitFor(() => expect(fired()).toEqual([["pr-sync", sha]]));
    await tick(11_000);
    expect(fired()).toHaveLength(1);
  });

  it("a hosted one waits for the next poll, and so does the catch-up", async () => {
    const path = nextRepo();
    const sha = "b".repeat(40);
    const pr = {
      number: 7,
      state: "OPEN",
      headSha: sha,
      baseRefName: "main",
      headRefName: "topic",
      title: "T",
      author: "me",
      createdAt: new Date().toISOString(),
      isDraft: false,
      reviewRequests: [],
    };
    // An old one of the user's: the catch-up writes a row about it.
    const old = { ...pr, number: 3, createdAt: "2020-01-01T00:00:00Z" };
    vi.mocked(forgePrPoll).mockResolvedValue([pr, old] as never);
    // An answer that an earlier view left in the cache.
    client.setQueryData(["repo", path, "pr-poll"], [pr, old]);
    begin(before);
    renderHook(() => usePrNotifications(path), { wrapper });
    await tick(61_000);
    expect(triggerAutomations).not.toHaveBeenCalled();
    expect(recordAutomationActivity).not.toHaveBeenCalled();
    // The notifications' own poll goes on.
    if (before !== "not loaded") expect(forgePrPoll).toHaveBeenCalled();
    await settle(settingsIn(null));
    await tick(61_000);
    await waitFor(() =>
      expect(fired().sort()).toEqual([
        ["pr-open", sha],
        ["pr-sync", sha],
        ["pr-sync", sha],
      ]),
    );
    expect(recordAutomationActivity).toHaveBeenCalled();
    await tick(61_000);
    expect(fired()).toHaveLength(3);
  });
});

it("the catch-up tries a head again only when the runner met a doubt", async () => {
  const path = nextRepo();
  const look = async () => {
    maybeCatchUpMissedOpen(
      path,
      [
        {
          ref: "7",
          currentHeadSha: "c".repeat(40),
          base: "main",
          head: "topic",
          title: "T",
          author: "me",
          createdAt: new Date().toISOString(),
          isDraft: false,
        },
      ],
      "me",
      false,
    );
    await tick(100);
  };
  await look();
  await look();
  expect(triggerAutomations).toHaveBeenCalledTimes(1);
  vi.mocked(triggerAutomations).mock.calls[0][2]?.();
  await look();
  await look();
  expect(triggerAutomations).toHaveBeenCalledTimes(2);
});
