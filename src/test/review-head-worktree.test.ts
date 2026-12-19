import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ReviewEvent, runAgentReview } from "@/lib/ai/agent";
import {
  REVIEW_HEAD_UNAVAILABLE,
  REVIEW_HEAD_UNKNOWN,
  runCliStream,
} from "@/lib/ai/stream";
import type { AiSettings } from "@/lib/ai/types";
import {
  forgePrView,
  gitBranchTips,
  gitFetchObjects,
  gitRemoveWorktree,
  gitReviewWorktree,
} from "@/lib/git/api";
import type { PrDetails } from "@/lib/git/types";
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
vi.mock("@/lib/git/api", async (importOriginal) => ({
  getSecret: async () => "test-key",
  gitFetchObjects: vi.fn(async () => undefined),
  gitRemoveWorktree: vi.fn(async () => undefined),
  gitReviewWorktree: vi.fn(),
  gitBranchTips: vi.fn(),
  forgePrView: vi.fn(),
  tipOf: (await importOriginal<typeof import("@/lib/git/api")>()).tipOf,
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
  vi.mocked(gitBranchTips).mockReset();
  vi.mocked(forgePrView).mockReset();
  vi.mocked(gitFetchObjects).mockClear();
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

const TIP = "89abcdef0123456789abcdef0123456789abcdef";
const codexOff = {
  provider: "codex-cli",
  model: "",
  cliRepoAware: false,
} as AiSettings;
const claudeOff = {
  provider: "claude-cli",
  model: "",
  cliRepoAware: false,
} as AiSettings;
const antigravityOn = {
  provider: "antigravity-cli",
  model: "",
  cliRepoAware: true,
} as AiSettings;

/** One `runCliStream` run with the given settings, head and requirement. */
function streamWith(
  settings: AiSettings,
  headSha: string | undefined,
  requireHead?: boolean,
) {
  return runCliStream({
    ai: settings,
    system: "s",
    prompt: "p",
    repoPath: "/r",
    headSha,
    requireHead,
    setText: () => undefined,
    setStatus: () => undefined,
    registerId: () => undefined,
  });
}

describe("which CLI runs prepare the reviewed commit", () => {
  it("a Codex review with repository access off runs in the prepared worktree", async () => {
    vi.mocked(gitReviewWorktree).mockResolvedValue("/wt");
    await streamWith(codexOff, HEAD, true);
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r", HEAD);
    expect(runDir()).toBe("/wt");
    expect(vi.mocked(runAgentReview).mock.calls[0]?.[0].repoAware).toBe(false);
    expect(gitRemoveWorktree).toHaveBeenCalledWith("/r", "/wt");
  });

  it("a Codex review stops when the worktree can't be prepared", async () => {
    vi.mocked(gitReviewWorktree).mockRejectedValue(new Error(REASON));
    await expect(streamWith(codexOff, HEAD, true)).rejects.toThrow(
      `${REVIEW_HEAD_UNAVAILABLE} ${REASON}`,
    );
    expect(runAgentReview).not.toHaveBeenCalled();
  });

  it.each([
    ["absent", undefined],
    ["empty", ""],
  ])(
    "a review that requires a head stops when none is known (%s)",
    async (_, headSha) => {
      // An Error argument matches the whole message, not a substring of it.
      await expect(streamWith(codexOff, headSha, true)).rejects.toThrow(
        new Error(REVIEW_HEAD_UNKNOWN),
      );
      expect(gitFetchObjects).not.toHaveBeenCalled();
      expect(gitReviewWorktree).not.toHaveBeenCalled();
      expect(runAgentReview).not.toHaveBeenCalled();
    },
  );

  it("a run that requires no head still runs in the repository folder", async () => {
    await streamWith(codexOff, undefined);
    expect(runDir()).toBe("/r");
    expect(gitReviewWorktree).not.toHaveBeenCalled();
  });

  it("a Claude review with repository access off does not prepare a worktree", async () => {
    await streamWith(claudeOff, HEAD, true);
    expect(runDir()).toBe("/r");
    expect(gitReviewWorktree).not.toHaveBeenCalled();
  });
});

describe("the review panel when the view supplied no head", () => {
  const diff = async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: false,
    files: [],
  });
  const localTarget: ReviewTarget = {
    kind: "local",
    repoPath: "/r-local",
    repoName: "r",
    lens: "origin",
    ref: "local-1",
  };
  const localContext: ReviewContext = {
    title: "t",
    body: "",
    commitSubjects: [],
    repoPath: "/r-local",
    lens: "origin",
    localRefs: { base: "main", head: "feature" },
    loadDiff: diff,
  };
  const remoteTarget: ReviewTarget = {
    kind: "remote",
    repoPath: "/r-remote",
    repoName: "r",
    lens: "upstream",
    ref: "9",
  };
  const remoteContext: ReviewContext = {
    title: "t",
    body: "",
    commitSubjects: [],
    repoPath: "/r-remote",
    lens: "upstream",
    loadDiff: diff,
  };
  const pr = (headSha: string | undefined) =>
    ({ headSha, commits: [] }) as unknown as PrDetails;

  /** Runs one panel review and returns its live entry. */
  async function review(
    target: ReviewTarget,
    settings: AiSettings,
    context: ReviewContext,
  ) {
    resetReview(reviewKey(target));
    await startReview(target, "t", settings, "general", context);
    return renderHook(() => useReviewRun(target)).result.current;
  }

  /** The one record a finished run saved. */
  async function saved() {
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalledTimes(1));
    return vi.mocked(saveReview).mock.calls[0]?.[1];
  }

  it("a local pull request with no comparison reads its head from the branch tip", async () => {
    vi.mocked(gitBranchTips).mockResolvedValue({ feature: TIP });
    vi.mocked(gitReviewWorktree).mockResolvedValue("/wt");
    const run = await review(localTarget, antigravityOn, localContext);
    expect(run.phase).toBe("done");
    expect(gitBranchTips).toHaveBeenCalledWith("/r-local", ["feature"]);
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r-local", TIP);
    expect((await saved())?.headSha).toBe(TIP);
  });

  it.each([
    ["omits the branch", () => Promise.resolve({})],
    ["fails", () => Promise.reject(new Error("git failed"))],
  ])(
    "a local pull request whose branch tip can't be read ends in the error state and saves nothing (the read %s)",
    async (_, answer) => {
      vi.mocked(gitBranchTips).mockImplementation(answer);
      const run = await review(localTarget, antigravityOn, localContext);
      expect(run.phase).toBe("error");
      expect(run.error).toBe(REVIEW_HEAD_UNKNOWN);
      expect(runAgentReview).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
    },
  );

  it("a remote pull request with no head reads it from the forge", async () => {
    vi.mocked(forgePrView).mockResolvedValue(pr(TIP));
    vi.mocked(gitReviewWorktree).mockResolvedValue("/wt");
    const run = await review(remoteTarget, codexOff, remoteContext);
    expect(run.phase).toBe("done");
    expect(forgePrView).toHaveBeenCalledTimes(1);
    expect(forgePrView).toHaveBeenCalledWith("/r-remote", 9, "upstream");
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r-remote", TIP);
    expect((await saved())?.headSha).toBe(TIP);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("offline"))],
    ["names no head", () => Promise.resolve(pr(undefined))],
  ])(
    "a remote pull request whose head the forge can't name ends in the error state and saves nothing (the read %s)",
    async (_, answer) => {
      vi.mocked(forgePrView).mockImplementation(answer);
      const run = await review(remoteTarget, codexOff, remoteContext);
      expect(run.phase).toBe("error");
      expect(run.error).toBe(REVIEW_HEAD_UNKNOWN);
      expect(runAgentReview).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
    },
  );

  it("a remote pull request that supplies its head makes no forge read", async () => {
    vi.mocked(forgePrView).mockResolvedValue(pr(TIP));
    vi.mocked(gitReviewWorktree).mockResolvedValue(null);
    const run = await review(remoteTarget, codexOff, {
      ...remoteContext,
      headSha: HEAD,
    });
    expect(run.phase).toBe("done");
    expect(forgePrView).not.toHaveBeenCalled();
  });

  it("a review that does not read the repository runs without a head", async () => {
    vi.mocked(gitBranchTips).mockResolvedValue({ feature: TIP });
    const run = await review(localTarget, claudeOff, localContext);
    expect(run.phase).toBe("done");
    expect(gitBranchTips).not.toHaveBeenCalled();
  });
});
