// A review on settings that may not be the user's ends before a key is read or a model is
// asked: from the panel's store, plain, agentic or queued, and from an automation.
import { renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiSettings } from "@/lib/ai/types";
import { useAutomationResults } from "@/lib/automations/results";
import { triggerAutomations } from "@/lib/automations/runner";
import { getSecret } from "@/lib/git/api";
import { emitNotification } from "@/lib/notifications/emit";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import {
  type ReviewContext,
  type ReviewTarget,
  resetReview,
  reviewKey,
  startReview,
  useReviewRun,
} from "@/lib/stores/reviews";
import { invoke } from "@/lib/tauri/invoke";
import { DOUBTS, sentence, settingsIn } from "./fixtures/settings-doubt";

const ai = vi.hoisted(() => ({ streamAi: vi.fn(), runCliStream: vi.fn() }));
vi.mock("@/lib/ai/stream", async (original) => ({
  ...(await original<object>()),
  ...ai,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
const DIFF = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-w\n+x\n";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
vi.mock("@/lib/git/api", () => ({
  getSecret: vi.fn(async () => "test-key"),
  gitCommitDiff: async () => ({ text: DIFF, truncated: false, files: [] }),
  gitFilterAiIgnored: async () => [],
  gitFetchObjects: async () => undefined,
  gitRemoveWorktree: async () => undefined,
  gitReviewWorktree: async () => undefined,
  forgeStatus: async () => {
    throw new Error("no forge");
  },
  forgePrExternalReviews: async () => [],
  forgePrView: async () => ({ headSha: HEAD, commits: [] }),
  readRepoAiIgnore: async () => [],
  readRepoInstructions: async () => null,
  repoOriginPath: async () => null,
  validateRepo: async () => ({ root: "/r", name: "r" }),
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<object>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/automations/store", () => ({
  loadAutomations: async () => ({
    schemaVersion: 2,
    lifecycles: { commit: { actions: { general: { enabled: true } } } },
    repos: {},
  }),
  repoAutomationsFor: async () => undefined,
}));
vi.mock("@/lib/automations/history", () => ({
  recordAutomationActivity: async () => "entry",
  updateAutomationActivity: async () => undefined,
}));
vi.mock("@/lib/tauri/invoke", async (original) => ({
  ...(await original<object>()),
  invoke: vi.fn(async () => true),
}));
vi.mock("@/lib/ai/prior-context", () => ({
  resolvePriorContext: async () => ({}),
}));
vi.mock("@/lib/ai/external-context", () => ({
  resolveExternalContext: async () => ({}),
}));
vi.mock("@/lib/ai/own-context", () => ({
  resolveOwnCommentsContext: async () => ({}),
}));
vi.mock("@/lib/ai/notes-context", () => ({
  resolveReviewerNotesContext: async () => ({}),
}));
vi.mock("@/lib/ai/docs-context", () => ({
  resolveDocSurfacesContext: async () => ({}),
}));
vi.mock("@/lib/ai/context-budget", async (original) => {
  const real = await original<typeof import("@/lib/ai/context-budget")>();
  return {
    ...real,
    resolveBudgetProfile: async () => real.DEFAULT_BUDGET_PROFILE,
  };
});
vi.mock("@/lib/pulls/reviews-history", async (original) => ({
  ...(await original<object>()),
  saveReview: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<object>()),
  repoIdentity: async (path: string) => path,
  repoIdentityUnmemoized: async (path: string) => path,
}));

const target: ReviewTarget = {
  kind: "remote",
  repoPath: "/r",
  repoName: "r",
  lens: "origin",
  ref: "7",
};
const context = {
  title: "t",
  body: "",
  commitSubjects: [],
  repoPath: "/r",
  lens: "origin",
  loadDiff: async () => ({ text: DIFF, truncated: false, files: [] }),
} as unknown as ReviewContext;
const HTTP = { provider: "openai", model: "m" } as AiSettings;
const AGENTIC = {
  provider: "claude-cli",
  model: "m",
  cliRepoAware: true,
} as AiSettings;

const entry = () => renderHook(() => useReviewRun(target)).result.current;
const review = (config: AiSettings, mode: "general" | "security" = "general") =>
  startReview(target, "t", config, mode, context);

function expectNothingAsked() {
  expect(ai.streamAi).not.toHaveBeenCalled();
  expect(ai.runCliStream).not.toHaveBeenCalled();
  expect(getSecret).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockReset();
  resetReview(reviewKey(target));
});

describe.each(DOUBTS)("a review with %s settings", (doubt) => {
  beforeEach(() =>
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt)),
  );

  it.each([
    ["plain", HTTP],
    ["agentic", AGENTIC],
  ])("ends in its error phase: %s", async (_, config) => {
    await review(config);
    expect(entry()).toMatchObject({ phase: "error", error: sentence(doubt) });
    expect(emitNotification).toHaveBeenCalledOnce();
    expect(vi.mocked(emitNotification).mock.calls[0][0].row.kind).toBe(
      "review-failed",
    );
    expectNothingAsked();
  });

  it("frees its slot each time", async () => {
    // More than any lane holds.
    for (let i = 0; i < 6; i++) await review(HTTP);
    expect(entry().phase).toBe("error");
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(null));
    await review(HTTP);
    expect(ai.streamAi).toHaveBeenCalledOnce();
  });

  it("refuses a queued one when its turn comes", async () => {
    vi.mocked(loadSettings).mockResolvedValueOnce(settingsIn(null));
    let finish!: () => void;
    ai.streamAi.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const first = review(HTTP);
    await vi.waitFor(() => expect(ai.streamAi).toHaveBeenCalledOnce());
    await review(HTTP, "security");
    expect(entry().queuedMode).toBe("security");
    finish();
    await first;
    await vi.waitFor(() =>
      expect(entry()).toMatchObject({
        phase: "error",
        mode: "security",
        error: sentence(doubt),
      }),
    );
    expect(ai.streamAi).toHaveBeenCalledOnce();
  });
});

describe("an automated review whose settings fall in doubt after it began", () => {
  const commands = () => vi.mocked(invoke).mock.calls.map(([name]) => name);
  const add = vi.fn(async () => undefined);
  const start = (first: Partial<AppSettings>, then: AppSettings) => {
    useAutomationResults.setState({ add });
    vi.mocked(loadSettings)
      .mockResolvedValueOnce(settingsIn(null, first))
      .mockResolvedValue(then);
    triggerAutomations({
      kind: "commit",
      repoPath: "/r",
      hash: "abcdef1234567",
      title: "t",
      branch: "main",
    });
  };

  it.each(
    DOUBTS.flatMap((doubt) =>
      [true, false].map((cliRepoAware) => [doubt, cliRepoAware] as const),
    ),
  )("fails, %s, repository-aware %s", async (doubt, cliRepoAware) => {
    start({ reviewAi: { ...AGENTIC, cliRepoAware } }, settingsIn(doubt));
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).toContain(
      sentence(doubt),
    );
    await vi.waitFor(() =>
      expect(commands()).toEqual([
        "claim_automation_run",
        "release_automation_claim",
      ]),
    );
    expect(add).not.toHaveBeenCalled();
    expectNothingAsked();
  });

  it("runs when they don't", async () => {
    ai.runCliStream.mockImplementation(
      async (args: { setText: (t: string) => void }) => args.setText("Good."),
    );
    start({ reviewAi: AGENTIC }, settingsIn(null, { reviewAi: AGENTIC }));
    await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
  });
});
