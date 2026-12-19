import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ReviewEvent, runAgentReview } from "@/lib/ai/agent";
import { REVIEW_HEAD_UNAVAILABLE, runCliStream } from "@/lib/ai/stream";
import type { AiSettings } from "@/lib/ai/types";
import { gitRemoveWorktree, gitReviewWorktree } from "@/lib/git/api";
import { saveReview } from "@/lib/pulls/reviews-history";
import {
  type ReviewContext,
  type ReviewTarget,
  resetReview,
  reviewKey,
  startReview,
  useReviewRun,
} from "@/lib/stores/reviews";

// A repo-aware review reads the pull request's head from a review worktree; when
// that worktree can't be prepared the review must stop, never read the live checkout.

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentReview: vi.fn(),
}));
vi.mock("@/lib/git/api", () => ({
  getSecret: async () => "test-key",
  gitFetchObjects: async () => undefined,
  gitRemoveWorktree: vi.fn(async () => undefined),
  gitReviewWorktree: vi.fn(),
  forgePrExternalReviews: async () => [],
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
vi.mock("@/lib/git/repo-identity", () => ({
  repoIdentity: async (p: string) => p,
}));

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const REASON = "the head commit isn't in this repository";
const ai = {
  provider: "claude-cli",
  model: "",
  cliRepoAware: true,
} as AiSettings;

/** One streamed run through `runCliStream`, returning its final text. */
async function streamRun(): Promise<string> {
  let text = "";
  await runCliStream({
    ai,
    system: "s",
    prompt: "p",
    repoPath: "/r",
    headSha: HEAD,
    setText: (t) => {
      text = t;
    },
    setStatus: () => undefined,
    registerId: () => undefined,
  });
  return text;
}

/** The working directory the one agent run was started in. */
const runDir = () => vi.mocked(runAgentReview).mock.calls[0]?.[0].repoPath;

beforeEach(() => {
  vi.mocked(gitReviewWorktree).mockReset();
  vi.mocked(gitRemoveWorktree).mockClear();
  vi.mocked(saveReview).mockClear();
  vi.mocked(runAgentReview).mockReset();
  vi.mocked(runAgentReview).mockImplementation(async (args) => {
    const done: ReviewEvent = {
      kind: "done",
      text: "Looks good.",
      isError: false,
      costUsd: null,
    };
    args.onEvent(done);
    return done;
  });
});

describe("a repo-aware review's head worktree", () => {
  it("stops before the agent starts when the worktree can't be prepared", async () => {
    vi.mocked(gitReviewWorktree).mockRejectedValue(new Error(REASON));
    await expect(streamRun()).rejects.toThrow(
      `${REVIEW_HEAD_UNAVAILABLE} ${REASON}`,
    );
    expect(runAgentReview).not.toHaveBeenCalled();
  });

  it("runs in the live checkout when it is already at the head", async () => {
    vi.mocked(gitReviewWorktree).mockResolvedValue(null);
    expect(await streamRun()).toBe("Looks good.");
    expect(runDir()).toBe("/r");
    expect(gitRemoveWorktree).not.toHaveBeenCalled();
  });

  it("runs in the prepared worktree and releases it after", async () => {
    vi.mocked(gitReviewWorktree).mockResolvedValue("/wt");
    expect(await streamRun()).toBe("Looks good.");
    expect(runDir()).toBe("/wt");
    expect(gitRemoveWorktree).toHaveBeenCalledWith("/r", "/wt");
  });
});

describe("the review panel when the head worktree can't be prepared", () => {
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
    headSha: HEAD,
    loadDiff: async () => ({
      text: "diff --git a/f b/f\n+x\n",
      truncated: false,
      files: [],
    }),
  };

  it("ends in the error state with the message and saves nothing", async () => {
    vi.mocked(gitReviewWorktree).mockRejectedValue(new Error(REASON));
    resetReview(reviewKey(target));
    await startReview(target, "t", ai, "general", context);
    const run = renderHook(() => useReviewRun(target)).result.current;
    expect(run.phase).toBe("error");
    expect(run.error).toBe(`${REVIEW_HEAD_UNAVAILABLE} ${REASON}`);
    expect(run.text).toBe("");
    expect(runAgentReview).not.toHaveBeenCalled();
    expect(saveReview).not.toHaveBeenCalled();
  });
});

describe("the review panel's kept output after a timed-out run", () => {
  const target: ReviewTarget = {
    kind: "remote",
    repoPath: "/r-partial",
    repoName: "r",
    lens: "origin",
    ref: "8",
  };
  const context: ReviewContext = {
    title: "t",
    body: "",
    commitSubjects: [],
    repoPath: "/r-partial",
    lens: "origin",
    headSha: HEAD,
    loadDiff: async () => ({
      text: "diff --git a/f b/f\n+x\n",
      truncated: false,
      files: [],
    }),
  };

  /** A run that sends `notes`, streams some findings, then hits its deadline. */
  function timedOutRun(notes: string[]) {
    vi.mocked(gitReviewWorktree).mockResolvedValue(null);
    vi.mocked(runAgentReview).mockImplementation(async (args) => {
      for (const text of notes)
        args.onEvent({ kind: "notice", code: "agyToolBlocked", text });
      args.onEvent({ kind: "delta", text: "Partial findings." });
      const failed: ReviewEvent = {
        kind: "error",
        message: "The review timed out.",
        partialText: null,
        timedOut: true,
      };
      args.onEvent(failed);
      return failed;
    });
  }

  /** The one record the failure saved. */
  async function savedPartial() {
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalledTimes(1));
    return vi.mocked(saveReview).mock.calls[0]?.[1];
  }

  it("keeps the run's warnings on the partial record", async () => {
    timedOutRun(["A step was blocked.", "A step was blocked.", "Another."]);
    resetReview(reviewKey(target));
    await startReview(target, "t", ai, "general", context);
    expect(await savedPartial()).toMatchObject({
      phase: "error",
      text: "Partial findings.",
      notices: ["A step was blocked.", "Another."],
    });
  });

  it("leaves the field off a partial record when the run sent none", async () => {
    timedOutRun([]);
    resetReview(reviewKey(target));
    await startReview(target, "t", ai, "general", context);
    const record = await savedPartial();
    expect(record).toMatchObject({ phase: "error" });
    expect(record).not.toHaveProperty("notices");
  });
});
