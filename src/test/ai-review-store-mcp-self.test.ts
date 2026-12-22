import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { remoteReviewDiff } from "@/features/pulls/review-diff";
import { FORGE_DIFF_READ_LIMIT_BYTES } from "@/lib/ai/forge-diff-limit";
import { buildReviewTools } from "@/lib/ai/review-tools";
import { REVIEW_HEAD_UNKNOWN, streamAi } from "@/lib/ai/stream";
import type { AiProviderId, AiSettings } from "@/lib/ai/types";
import {
  forgePrDiffAt,
  forgePrView,
  gitBranchTips,
  gitMergeBase,
} from "@/lib/git/api";
import type { PrDetails } from "@/lib/git/types";
import {
  cancelReview,
  type ReviewContext,
  type ReviewTarget,
  resetReview,
  reviewKey,
  startReview,
  useReviewRun,
} from "@/lib/stores/reviews";

const h = vi.hoisted(() => ({
  /** The text the ignore filter leaves; null keeps the diff whole. */
  filteredText: null as string | null,
}));

vi.mock("@/lib/ai/stream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/stream")>()),
  streamAi: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ai/model-factory", () => ({ createModel: () => ({}) }));
vi.mock("@/lib/ai/review-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/review-tools")>()),
  buildReviewTools: vi.fn(() => ({})),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  getSecret: async () => "test-key",
  gitFetchObjects: async () => undefined,
  gitRemoveWorktree: async () => undefined,
  gitReviewWorktree: async () => undefined,
  forgePrExternalReviews: async () => [],
  gitMergeBase: vi.fn(),
  gitBranchTips: vi.fn(),
  forgePrView: vi.fn(),
  forgePrDiffAt: vi.fn(),
  forgePrHeadProof: vi.fn(),
  tipOf: (await importOriginal<typeof import("@/lib/git/api")>()).tipOf,
  readRepoInstructions: async () => null,
}));
vi.mock("@/lib/settings/api", () => ({
  loadSettings: async () => ({ aiIgnorePatterns: [], globalInstructions: "" }),
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: async () => [],
  filterDiffByAiIgnore: async (a: { text: string; files: unknown[] }) => ({
    text: h.filteredText ?? a.text,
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

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const BASE_TIP = "fedcba9876543210fedcba9876543210fedcba98";
const TIP = "89abcdef0123456789abcdef0123456789abcdef";

// Every review reads its commit first: the remote target's from the forge, a
// local one's from its branch tips.
beforeEach(() => {
  h.filteredText = null;
  vi.mocked(forgePrView).mockReset();
  vi.mocked(forgePrView).mockResolvedValue({
    headSha: HEAD,
    commits: [],
  } as unknown as PrDetails);
  vi.mocked(gitBranchTips).mockReset();
  vi.mocked(gitBranchTips).mockResolvedValue({ main: BASE_TIP, feature: TIP });
});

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

const FILES_LINE =
  "The changed files are checked out in your working directory";

/** The arguments the one `streamAi` call of a review received. */
async function reviewRun(
  provider: AiProviderId,
  cliRepoAware: boolean,
  ctx: ReviewContext = context,
) {
  vi.mocked(streamAi).mockClear();
  resetReview(reviewKey(target));
  const ai = { provider, model: "", cliRepoAware } as AiSettings;
  await startReview(target, "t", ai, "general", ctx);
  expect(streamAi).toHaveBeenCalledTimes(1);
  return vi.mocked(streamAi).mock.calls[0][0];
}

/** The arguments the one `streamAi` call of an agentic review received. */
function agenticRun(provider: AiProviderId) {
  return reviewRun(provider, true);
}

describe("an agentic review's MCP tools", () => {
  beforeEach(() => vi.mocked(streamAi).mockClear());

  it("are not handed to Antigravity", async () => {
    expect((await agenticRun("antigravity-cli")).mcpSelf).toBe(false);
  });

  it("are handed to Claude", async () => {
    expect((await agenticRun("claude-cli")).mcpSelf).toBe(true);
  });

  it("are not handed to Codex", async () => {
    expect((await agenticRun("codex-cli")).mcpSelf).toBe(false);
  });
});

describe("an agentic review's working directory", () => {
  it("an Antigravity agentic review's prompt doesn't claim the files are in its working directory", async () => {
    expect((await agenticRun("antigravity-cli")).system).not.toContain(
      FILES_LINE,
    );
  });

  it("a Claude agentic review's prompt says the files are checked out", async () => {
    expect((await agenticRun("claude-cli")).system).toContain(FILES_LINE);
  });
});

const truncatedContext: ReviewContext = {
  ...context,
  loadDiff: async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: true,
    files: [],
  }),
};

const PARTIAL_LINE =
  "[diff truncated — Review what is shown and note that coverage is partial.]";
const BY_PATH_LINE =
  "[diff truncated — Read the full contents of the changed files by absolute path from the repository named at the top of this prompt to review the changes in full. Coverage is your responsibility — read every changed file you can first, and report partial coverage for files you could not read (for example deleted ones) and for changes you cannot reconstruct from the files at the reviewed commit (removed lines, the original text of replaced lines), naming them.]";
const ON_DISK_LINE =
  "[diff truncated — Read the omitted or clipped files directly in your working directory and/or pull each file the prompt cut or left out with the `pull_request_diff` tool, passing its path (`get_pull_request` lists the changed files) to review the rest of the changes. Coverage is your responsibility — recover what is missing with these tools first, then report partial coverage for whatever stays unread (their output is capped too), naming it. The diff GitDesktop read for this pull request may itself have been cut at its read limit, so a file past that point has its changes in neither this prompt nor `pull_request_diff`: read it with `read_file` where it still exists, and name the files you could not cover.]";

describe("a truncated diff's coverage line", () => {
  it("tells an agentic Antigravity review to read the changed files by path", async () => {
    const { prompt } = await reviewRun(
      "antigravity-cli",
      true,
      truncatedContext,
    );
    expect(prompt).toContain(BY_PATH_LINE);
    expect(prompt).not.toContain(PARTIAL_LINE);
  });

  it("keeps the partial-coverage line for a diff-only Antigravity review", async () => {
    const { prompt } = await reviewRun(
      "antigravity-cli",
      false,
      truncatedContext,
    );
    expect(prompt).toContain(PARTIAL_LINE);
    expect(prompt).not.toContain(BY_PATH_LINE);
  });

  it("a Codex review with repository access off keeps the non-agentic prompt", async () => {
    const { system, prompt } = await reviewRun(
      "codex-cli",
      false,
      truncatedContext,
    );
    expect(system).not.toContain(FILES_LINE);
    expect(prompt).toContain(PARTIAL_LINE);
  });

  it("keeps the working-directory line for an agentic Claude review", async () => {
    const { prompt } = await reviewRun("claude-cli", true, truncatedContext);
    expect(prompt).toContain(ON_DISK_LINE);
    expect(prompt).not.toContain(BY_PATH_LINE);
  });
});

const localTarget: ReviewTarget = {
  kind: "local",
  repoPath: "/r",
  repoName: "r",
  lens: "origin",
  ref: "local-pr-1",
};
const localContext: ReviewContext = {
  ...truncatedContext,
  localRefs: { base: "main", head: "feature" },
};
const FORK = "f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0";
const REPORT_COVERAGE =
  "Coverage is your responsibility — read every changed file you can first, and report partial coverage for files you could not read (for example deleted ones) and for changes you cannot reconstruct from the files at the reviewed commit (removed lines, the original text of replaced lines), naming them.";

const FALLBACK_NOTE = `[diff truncated — Read the omitted or clipped files directly in your working directory to review the changes in full. ${REPORT_COVERAGE}]`;

/** The truncation note of one agentic Claude review of a local pull request. */
async function localTruncationNote(): Promise<string> {
  vi.mocked(streamAi).mockClear();
  resetReview(reviewKey(localTarget));
  const ai = {
    provider: "claude-cli",
    model: "",
    cliRepoAware: true,
  } as AiSettings;
  await startReview(localTarget, "t", ai, "general", localContext);
  expect(streamAi).toHaveBeenCalledTimes(1);
  const { prompt } = vi.mocked(streamAi).mock.calls[0][0];
  const start = prompt.indexOf("[diff truncated —");
  expect(start).toBeGreaterThanOrEqual(0);
  return prompt.slice(start, prompt.indexOf("]", start) + 1);
}

describe("a local pull request's truncated diff", () => {
  // A hook that returns a function has it called as cleanup, so the reset returns nothing.
  beforeEach(() => {
    vi.mocked(gitMergeBase).mockReset();
  });

  it("names diff_refs over the fork point and the head", async () => {
    vi.mocked(gitMergeBase).mockResolvedValue({
      mergeBase: FORK,
      compareRev: "refs/heads/feature",
    });
    const note = await localTruncationNote();
    expect(gitMergeBase).toHaveBeenCalledWith(
      "/r",
      `${BASE_TIP}^{commit}`,
      `${TIP}^{commit}`,
    );
    expect(note).toContain(
      `pull each file the prompt cut or left out with the \`diff_refs\` tool (base \`${FORK}\`, head \`${TIP}\`), passing its path to review the rest of the changes.`,
    );
    expect(note).not.toContain("pull_request_diff");
    const sent = vi.mocked(streamAi).mock.calls[0]?.[0];
    expect(sent?.headSha).toBe(TIP);
    expect(JSON.stringify(sent)).not.toContain("^{commit}");
  });

  it("reads the fork point from the bare base name when the base tip is unread", async () => {
    vi.mocked(gitBranchTips).mockResolvedValue({ feature: TIP });
    vi.mocked(gitMergeBase).mockResolvedValue({
      mergeBase: FORK,
      compareRev: "refs/heads/feature",
    });
    await localTruncationNote();
    expect(gitMergeBase).toHaveBeenCalledWith("/r", "main", `${TIP}^{commit}`);
  });

  it("has the reader report what it could not read when the fork-point read fails", async () => {
    vi.mocked(gitMergeBase).mockRejectedValue(new Error("no base"));
    expect(await localTruncationNote()).toBe(FALLBACK_NOTE);
  });

  it("has the reader report what it could not read when the fork point is empty", async () => {
    vi.mocked(gitMergeBase).mockResolvedValue({
      mergeBase: "",
      compareRev: "",
    });
    expect(await localTruncationNote()).toBe(FALLBACK_NOTE);
  });
});

/** One review of the local pull request by an HTTP provider; its live entry. */
async function httpLocalReview(cliRepoAware: boolean) {
  vi.mocked(streamAi).mockClear();
  resetReview(reviewKey(localTarget));
  const ai = { provider: "anthropic", model: "", cliRepoAware } as AiSettings;
  await startReview(localTarget, "t", ai, "general", localContext);
  return renderHook(() => useReviewRun(localTarget)).result.current;
}

describe("an HTTP review of a local pull request", () => {
  beforeEach(() => {
    vi.mocked(gitMergeBase).mockReset();
    vi.mocked(gitMergeBase).mockResolvedValue({
      mergeBase: FORK,
      compareRev: "refs/heads/feature",
    });
    vi.mocked(gitBranchTips).mockReset();
    vi.mocked(gitBranchTips).mockResolvedValue({ feature: TIP });
    vi.mocked(buildReviewTools).mockClear();
  });

  it("hands its tools the branch tip when it reads the repository", async () => {
    await httpLocalReview(true);
    expect(streamAi).toHaveBeenCalledTimes(1);
    expect(gitBranchTips).toHaveBeenCalledWith("/r", ["main", "feature"]);
    expect(buildReviewTools).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildReviewTools).mock.calls[0]?.[0].headSha).toBe(TIP);
  });

  it("still reads its head with repository access off, and builds no tools", async () => {
    await httpLocalReview(false);
    expect(streamAi).toHaveBeenCalledTimes(1);
    expect(gitBranchTips).toHaveBeenCalledWith("/r", ["main", "feature"]);
    expect(buildReviewTools).not.toHaveBeenCalled();
  });

  it.each([
    ["fails", () => Promise.reject(new Error("git failed"))],
    ["names no head", () => Promise.resolve({})],
  ])(
    "an agentic review whose head read %s stops with a message, builds no tools and runs no model",
    async (_, answer) => {
      vi.mocked(gitBranchTips).mockImplementation(answer);
      const run = await httpLocalReview(true);
      expect(run.phase).toBe("error");
      expect(run.error).toBe(REVIEW_HEAD_UNKNOWN);
      expect(buildReviewTools).not.toHaveBeenCalled();
      expect(streamAi).not.toHaveBeenCalled();
    },
  );
});

describe("a panel review of a forge diff that may be cut at the read limit", () => {
  const SHORT_DIFF =
    "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n";
  const view = {
    headSha: HEAD,
    commits: [],
    files: [{ path: "f", additions: 1, deletions: 0 }],
    baseRefName: "main",
    baseSha: null,
    url: "",
  } as unknown as PrDetails;
  const forgeContext: ReviewContext = {
    ...context,
    loadDiff: (at, signal) =>
      remoteReviewDiff("/r", 7, "origin", view, at, signal),
  };

  it.each([
    ["at the read limit", FORGE_DIFF_READ_LIMIT_BYTES, true],
    ["one byte under where a cut ends", FORGE_DIFF_READ_LIMIT_BYTES - 4, false],
  ] as const)(
    "tells the reviewer whether coverage is partial for a forge text %s, though filtering shortened it",
    async (_, bytes, cut) => {
      vi.mocked(forgePrView).mockResolvedValue(view);
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: SHORT_DIFF + "x".repeat(bytes - SHORT_DIFF.length),
        headProof: "proven",
      });
      h.filteredText = SHORT_DIFF;
      vi.mocked(streamAi).mockImplementationOnce(async (opts) => {
        opts.setText("Looks good.");
      });
      const { prompt } = await reviewRun("claude-cli", false, forgeContext);
      // The filtered text reached the prompt, so the budget cut nothing.
      expect(prompt).not.toContain("x".repeat(100));
      const run = renderHook(() => useReviewRun(target)).result.current;
      expect(run.phase).toBe("done");
      if (cut) {
        expect(prompt).toContain("[diff truncated");
        expect(prompt).toContain(
          "Review what is shown and note that coverage is partial.",
        );
        expect(run.truncatedCoverage).toBe(true);
      } else {
        expect(prompt).not.toContain("[diff truncated");
        expect(run.truncatedCoverage).toBe(false);
      }
    },
  );
});

describe("a local pull request review stopped during its fork-point read", () => {
  it("a cancel during the fork-point read frees the lane", async () => {
    const answers: Array<() => void> = [];
    vi.mocked(gitMergeBase).mockReset();
    vi.mocked(gitMergeBase).mockImplementation(
      () =>
        new Promise((resolve) => {
          answers.push(() =>
            resolve({ mergeBase: FORK, compareRev: "refs/heads/feature" }),
          );
        }),
    );
    const ai = {
      provider: "claude-cli",
      model: "",
      cliRepoAware: true,
    } as AiSettings;
    /** The run's phase, read from a hook unmounted once read. */
    const phaseOf = (t: ReviewTarget) => {
      const { result, unmount } = renderHook(() => useReviewRun(t));
      const { phase } = result.current;
      unmount();
      return phase;
    };
    // More reviews than the local lane's largest cap, so one always waits.
    const targets = Array.from({ length: 9 }, (_, i) => ({
      ...localTarget,
      ref: `local-pr-lane-${i + 1}`,
    }));
    const runs: Promise<void>[] = [];
    try {
      for (const t of targets) {
        resetReview(reviewKey(t));
        runs.push(startReview(t, "t", ai, "general", localContext));
      }
      await vi.waitFor(() => {
        const running = targets.filter((t) => phaseOf(t) === "running");
        expect(running.length).toBeGreaterThan(0);
        expect(gitMergeBase).toHaveBeenCalledTimes(running.length);
      });
      const queued = targets.filter((t) => phaseOf(t) === "queued");
      expect(queued.length).toBeGreaterThan(0);
      const waiting = vi.mocked(gitMergeBase).mock.calls.length;
      cancelReview(reviewKey(targets[0]));
      await vi.waitFor(() => {
        expect(phaseOf(queued[0])).toBe("running");
        expect(gitMergeBase).toHaveBeenCalledTimes(waiting + 1);
      });
      // No fork-point read has answered yet, the cancelled run's included.
      expect(answers).toHaveLength(waiting + 1);
    } finally {
      for (const t of targets) cancelReview(reviewKey(t));
      for (const answer of answers) answer();
      await Promise.all(runs);
      for (const t of targets) resetReview(reviewKey(t));
      vi.mocked(gitMergeBase).mockReset();
    }
  });
});
