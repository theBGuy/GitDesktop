// While the settings may not be the user's no automation starts, and nothing of the user's
// is read, claimed or cleared for one.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearDismissedHead } from "@/lib/automations/dismissals";
import { recordAutomationActivity } from "@/lib/automations/history";
import {
  type AutomationEvent,
  rerunAutomation,
  runAutomationNow,
  triggerAutomations,
} from "@/lib/automations/runner";
import { loadAutomations, loadAutomationsFresh } from "@/lib/automations/store";
import { maybeFireSync } from "@/lib/automations/sync";
import { useBackgroundPrSync } from "@/lib/automations/useBackgroundPrSync";
import { forgeBackgroundStatuses, forgePrPoll } from "@/lib/git/api";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { useConfirm } from "@/lib/stores/confirm";
import { resetReview } from "@/lib/stores/reviews";
import { invoke } from "@/lib/tauri/invoke";
import { DOUBTS, sentence, settingsIn } from "./fixtures/settings-doubt";

const RULES = {
  schemaVersion: 2,
  lifecycles: {
    commit: { actions: { general: { enabled: true } } },
    "pr-sync": { actions: { general: { enabled: true } } },
  },
  repos: {},
};
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<object>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/automations/store", async (original) => ({
  ...(await original<object>()),
  loadAutomations: vi.fn(),
  loadAutomationsFresh: vi.fn(),
  repoAutomationsFor: async () => undefined,
}));
vi.mock("@/lib/automations/dismissals", async (original) => ({
  ...(await original<object>()),
  clearDismissedHead: vi.fn(async () => undefined),
}));
vi.mock("@/lib/automations/history", async (original) => ({
  ...(await original<object>()),
  recordAutomationActivity: vi.fn(async () => "entry"),
  updateAutomationActivity: vi.fn(async () => undefined),
}));
vi.mock("@/lib/pulls/local", async (original) => ({
  ...(await original<object>()),
  reloadLocalPrs: async () => undefined,
  listLocalPrs: async () => [
    { id: "lp-1", head: "topic", base: "main", title: "T", status: "open" },
  ],
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<object>()),
  gitBranchTips: async () => ({ topic: "a".repeat(40) }),
  gitLogRange: async () => [],
  forgeBackgroundStatuses: vi.fn(),
  forgePrPoll: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<object>()),
  repoIdentity: async (path: string) => path,
}));
vi.mock("@/lib/tauri/invoke", async (original) => ({
  ...(await original<object>()),
  invoke: vi.fn(async () => true),
}));

vi.mock("@/lib/stores/reviews", async (original) => ({
  ...(await original<object>()),
  resetReview: vi.fn(),
}));

const REPO = "C:/repos/shop";
const COMMIT: AutomationEvent = {
  kind: "commit",
  repoPath: REPO,
  hash: "abcdef1234567",
  title: "t",
  branch: "main",
};
const PR: AutomationEvent = {
  kind: "pr-sync",
  repoPath: REPO,
  base: "main",
  head: "topic",
  headSha: "a".repeat(40),
  title: "t",
  body: "",
  commitSubjects: [],
  target: { type: "remote", number: 7 },
};
const said = () => vi.mocked(toast.info).mock.calls.map(([text]) => text);
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const runNow = () => runAutomationNow(REPO, { kind: "local", id: "lp-1" });

function expectUntouched() {
  expect(loadAutomations).not.toHaveBeenCalled();
  expect(loadAutomationsFresh).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(clearDismissedHead).not.toHaveBeenCalled();
  expect(recordAutomationActivity).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadAutomations).mockResolvedValue(RULES as never);
  vi.mocked(loadAutomationsFresh).mockResolvedValue(RULES as never);
  useConfirm.setState(useConfirm.getInitialState(), true);
});

describe.each(DOUBTS)("with %s settings", (doubt) => {
  beforeEach(() =>
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt)),
  );

  it("a lifecycle event starts nothing", async () => {
    triggerAutomations(COMMIT);
    triggerAutomations(PR);
    await vi.waitFor(() => expect(loadSettings).toHaveBeenCalledTimes(2));
    await settled();
    expectUntouched();
    expect(said()).toEqual([]);
  });

  it("a re-run says why, and keeps its row and its dismissal", async () => {
    rerunAutomation(PR, "general", "stale");
    await vi.waitFor(() => expect(said()).toEqual([sentence(doubt)]));
    await settled();
    expectUntouched();
    expect(resetReview).not.toHaveBeenCalled();
  });

  it("Run now says why, asks nothing and can be pressed again", async () => {
    runNow();
    await vi.waitFor(() => expect(said()).toHaveLength(1));
    await settled();
    runNow();
    await vi.waitFor(() =>
      expect(said()).toEqual([sentence(doubt), sentence(doubt)]),
    );
    expectUntouched();
    expect(useConfirm.getState().request).toBeNull();
  });

  it("a doubt that begins while Run now asks stops it", async () => {
    vi.mocked(loadSettings).mockResolvedValueOnce(settingsIn(null));
    runNow();
    await vi.waitFor(() =>
      expect(useConfirm.getState().request).not.toBeNull(),
    );
    useConfirm.getState().request?.resolve(true, false);
    await vi.waitFor(() => expect(said()).toEqual([sentence(doubt)]));
    expect(loadAutomationsFresh).not.toHaveBeenCalled();
    expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).not.toContain(
      "claim_automation_run",
    );
  });

  it("a doubt that begins after a re-run's own check stops it", async () => {
    vi.mocked(loadSettings).mockResolvedValueOnce(settingsIn(null));
    rerunAutomation(COMMIT, "general", "stale");
    await vi.waitFor(() => expect(said()).toEqual([sentence(doubt)]));
    expectUntouched();
  });

  it("the background tick asks no forge, and the first one after it does", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const recentRepos = [
        { path: REPO, name: "shop" },
      ] as AppSettings["recentRepos"];
      vi.mocked(loadSettings).mockResolvedValue(
        settingsIn(doubt, { recentRepos }),
      );
      vi.mocked(forgeBackgroundStatuses).mockResolvedValue([
        { path: REPO, ready: true, login: "me" },
      ] as never);
      vi.mocked(forgePrPoll).mockResolvedValue([]);
      const client = new QueryClient();
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children);
      const { unmount } = renderHook(useBackgroundPrSync, { wrapper });
      const answer = () => client.getQueryData(["background-pr-sync"]);
      await vi.waitFor(() => expect(answer()).toEqual({ polled: 0 }));
      expect(loadAutomations).not.toHaveBeenCalled();
      expect(forgeBackgroundStatuses).not.toHaveBeenCalled();
      vi.mocked(loadSettings).mockResolvedValue(
        settingsIn(null, { recentRepos }),
      );
      await act(() => vi.advanceTimersByTimeAsync(61_000));
      await vi.waitFor(() => expect(answer()).toEqual({ polled: 1 }));
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("with the user's settings the same event claims its run", async () => {
  vi.mocked(loadSettings).mockResolvedValue(settingsIn(null));
  triggerAutomations(COMMIT);
  await vi.waitFor(() =>
    expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).toContain(
      "claim_automation_run",
    ),
  );
});

describe("a head seen as the settings fall into doubt", () => {
  const see = (repoPath: string, currentHeadSha: string) => {
    maybeFireSync({
      repoPath,
      kind: "remote",
      ref: "7",
      currentHeadSha,
      base: "main",
      head: "topic",
      title: "t",
      body: "",
      commitSubjects: [],
    });
    return settled();
  };
  const [first, second] = ["a", "b"].map((one) => one.repeat(40));
  beforeEach(() => {
    // Nothing of a run past the settings matters here.
    vi.mocked(loadAutomations).mockResolvedValue({
      ...RULES,
      lifecycles: {},
    } as never);
  });

  it.each(DOUBTS)(
    "counts again once they are the user's: %s",
    async (doubt) => {
      const repo = `C:/repos/seen-${doubt}`;
      vi.mocked(loadSettings).mockResolvedValue(settingsIn(null));
      await see(repo, first);
      vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt));
      await see(repo, second);
      vi.mocked(loadSettings).mockResolvedValue(settingsIn(null));
      vi.mocked(loadSettings).mockClear();
      // The one that ran keeps its mark.
      await see(repo, first);
      expect(loadSettings).not.toHaveBeenCalled();
      await see(repo, second);
      expect(loadSettings).toHaveBeenCalledTimes(1);
      await see(repo, second);
      expect(loadSettings).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["hidden AI", "a failed run"])(
    "stays fired after %s",
    async (why) => {
      const repo = `C:/repos/${why}`;
      if (why === "hidden AI")
        vi.mocked(loadSettings).mockResolvedValue(
          settingsIn(null, { hideAi: true }),
        );
      else vi.mocked(loadSettings).mockRejectedValue(new Error("no"));
      await see(repo, first);
      await see(repo, first);
      expect(loadSettings).toHaveBeenCalledTimes(1);
    },
  );
});
