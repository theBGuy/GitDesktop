import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildReviewTools } from "@/lib/ai/review-tools";
import { streamAi } from "@/lib/ai/stream";
import type { AiProviderId, AiSettings } from "@/lib/ai/types";
import { gitBranchTips, gitMergeBase } from "@/lib/git/api";
import {
  type ReviewContext,
  type ReviewTarget,
  resetReview,
  reviewKey,
  startReview,
} from "@/lib/stores/reviews";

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
  headSha: "0123456789abcdef0123456789abcdef01234567",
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
  "[diff truncated — Read the omitted or clipped files directly in your working directory and/or pull the complete diff with the `pull_request_diff` tool to review the changes in full. Coverage is your responsibility — do not report partial coverage without first closing this gap.]";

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
    expect(gitMergeBase).toHaveBeenCalledWith("/r", "main", "feature");
    expect(note).toContain(
      `pull the missing ranges with the \`diff_refs\` tool (base \`${FORK}\`, head \`${context.headSha}\`)`,
    );
    expect(note).not.toContain("pull_request_diff");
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

const TIP = "89abcdef0123456789abcdef0123456789abcdef";
const headlessLocalContext: ReviewContext = {
  ...localContext,
  headSha: undefined,
};

/** One review of the local pull request by an HTTP provider, with no head from the view. */
async function httpLocalReview(cliRepoAware: boolean) {
  vi.mocked(streamAi).mockClear();
  resetReview(reviewKey(localTarget));
  const ai = { provider: "anthropic", model: "", cliRepoAware } as AiSettings;
  await startReview(localTarget, "t", ai, "general", headlessLocalContext);
  expect(streamAi).toHaveBeenCalledTimes(1);
}

describe("an HTTP review of a local pull request whose view supplied no head", () => {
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
    expect(gitBranchTips).toHaveBeenCalledWith("/r", ["feature"]);
    expect(buildReviewTools).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildReviewTools).mock.calls[0]?.[0].headSha).toBe(TIP);
  });

  it("reads no head when repository access is off", async () => {
    await httpLocalReview(false);
    expect(gitBranchTips).not.toHaveBeenCalled();
    expect(buildReviewTools).not.toHaveBeenCalled();
  });
});
