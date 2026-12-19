import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHANNEL_TERMINAL_WAIT_MS,
  type ReviewEvent,
  runAgentReview,
} from "@/lib/ai/agent";
import type { AiSettings } from "@/lib/ai/types";
import { saveReview } from "@/lib/pulls/reviews-history";
import {
  type ReviewContext,
  type ReviewTarget,
  resetReview,
  reviewKey,
  startReview,
  useReviewRun,
} from "@/lib/stores/reviews";
import { invoke } from "@/lib/tauri/invoke";

/** What the mocked `agent_review` command answers, when a case sets it. */
const h = vi.hoisted(() => ({
  agentReviewReply: null as unknown,
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: (message: unknown) => void = () => undefined;
  },
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...real,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) =>
      cmd === "agent_review"
        ? Promise.resolve(h.agentReviewReply)
        : real.invoke(cmd, args),
    ),
  };
});
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentReview: vi.fn(),
  cancelAgentReview: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ai/model-factory", () => ({ createModel: () => ({}) }));
vi.mock("@/lib/git/api", () => ({
  getSecret: async () => "test-key",
  gitFetchObjects: async () => undefined,
  gitRemoveWorktree: async () => undefined,
  gitReviewWorktree: async () => undefined,
  forgePrExternalReviews: async () => [],
  forgePrView: async () => ({
    headSha: "0123456789abcdef0123456789abcdef01234567",
    commits: [],
  }),
  readRepoInstructions: async () => null,
}));
vi.mock("@/lib/settings/api", () => ({
  loadSettings: async () => ({ aiIgnorePatterns: [], globalInstructions: "" }),
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: async () => [],
  filterDiffByAiIgnore: async (a: { text: string; files: unknown[] }) => ({
    text: a.text,
    files: a.files,
    excludedFiles: 0,
  }),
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
vi.mock("@/lib/ai/context-budget", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/ai/context-budget")>();
  return {
    ...real,
    resolveBudgetProfile: async () => real.DEFAULT_BUDGET_PROFILE,
  };
});
vi.mock("@/lib/pulls/reviews-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/reviews-history")>()),
  saveReview: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
}));

const BLOCKED = "A permission rule blocked Antigravity's shell step.";
const DENIED =
  "Antigravity skipped a step that needed a permission this run does not have (read_url).";
const TEXT = "No findings.";

const target: ReviewTarget = {
  kind: "remote",
  repoPath: "/r",
  repoName: "r",
  lens: "origin",
  ref: "7",
};
const context: ReviewContext = {
  title: "t",
  body: "",
  commitSubjects: [],
  repoPath: "/r",
  lens: "origin",
  loadDiff: async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: false,
    files: [],
  }),
};
const ai = {
  provider: "antigravity-cli",
  model: "",
  cliRepoAware: false,
} as AiSettings;

/** The two events an Antigravity review sends for one note. */
const note = (code: string, text: string): ReviewEvent[] => [
  { kind: "status", text },
  { kind: "notice", code, text },
];
const done: ReviewEvent = {
  kind: "done",
  text: TEXT,
  isError: false,
  costUsd: null,
};

/** Runs one review whose backend sends `events`, and returns the saved record. */
async function reviewWith(events: ReviewEvent[]) {
  vi.mocked(runAgentReview).mockImplementationOnce(async (args) => {
    for (const ev of events) args.onEvent(ev);
    return events.at(-1) ?? null;
  });
  vi.mocked(saveReview).mockClear();
  await startReview(target, "t", ai, "general", context);
  expect(saveReview).toHaveBeenCalledTimes(1);
  return vi.mocked(saveReview).mock.calls[0][1];
}
const entry = () => renderHook(() => useReviewRun(target)).result.current;

beforeEach(() => resetReview(reviewKey(target)));

describe("a review's notices", () => {
  it("keeps the distinct sentences in arrival order and saves them", async () => {
    const saved = await reviewWith([
      ...note("agyToolBlocked", BLOCKED),
      ...note("agyToolBlocked", BLOCKED),
      ...note("agyAutoDenied", DENIED),
      { kind: "delta", text: TEXT },
      done,
    ]);
    expect(entry().phase).toBe("done");
    expect(entry().notices).toEqual([BLOCKED, DENIED]);
    expect(saved.notices).toEqual([BLOCKED, DENIED]);
    expect(saved.text).toBe(TEXT);
  });

  it("starts the next run with none, and saves no key for a run that sent none", async () => {
    await reviewWith([...note("agyToolBlocked", BLOCKED), done]);
    expect(entry().notices).toEqual([BLOCKED]);
    const saved = await reviewWith([{ kind: "delta", text: TEXT }, done]);
    expect(entry().notices).toEqual([]);
    expect(saved).not.toHaveProperty("notices");
  });

  it("a warning the channel lost still reaches the panel and the saved review", async () => {
    const real =
      await vi.importActual<typeof import("@/lib/ai/agent")>("@/lib/ai/agent");
    vi.mocked(runAgentReview).mockImplementationOnce(real.runAgentReview);
    // The channel delivers nothing; the command returns the terminal and the
    // notice it sent.
    h.agentReviewReply = { terminal: done, notices: [BLOCKED] };
    vi.mocked(saveReview).mockClear();
    vi.useFakeTimers();
    try {
      const run = startReview(target, "t", ai, "general", context);
      await vi.waitFor(() =>
        expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toContain(
          "agent_review",
        ),
      );
      await vi.advanceTimersByTimeAsync(CHANNEL_TERMINAL_WAIT_MS);
      await run;
    } finally {
      vi.useRealTimers();
      h.agentReviewReply = null;
    }
    expect(entry().phase).toBe("done");
    expect(entry().notices).toEqual([BLOCKED]);
    expect(saveReview).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveReview).mock.calls[0][1].notices).toEqual([BLOCKED]);
  });
});
