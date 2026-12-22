import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiSettings } from "@/lib/ai/types";
import { repoOriginPath } from "@/lib/git/api";
import type { RepoOrigin } from "@/lib/git/types";
import { emitNotification } from "@/lib/notifications/emit";
import { saveReview } from "@/lib/pulls/reviews-history";
import {
  type ReviewContext,
  type ReviewTarget,
  resetReview,
  reviewKey,
  startReview,
  useReviewRun,
} from "@/lib/stores/reviews";
import { type Part, streamResult, text } from "./ai-stream-parts";

const streamTextMock = vi.hoisted(() => vi.fn());

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  streamText: streamTextMock,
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
  repoOriginPath: vi.fn(),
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

const settings = { provider: "openai", model: "m" } as AiSettings;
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

const streamOf = (parts: Part[]) =>
  streamTextMock.mockReturnValue(streamResult(parts));

const key = reviewKey(target);
const state = () => renderHook(() => useReviewRun(target)).result.current;

describe("single-pass review store with an API provider", () => {
  beforeEach(() => {
    streamTextMock.mockReset();
    vi.mocked(saveReview).mockClear();
    resetReview(key);
  });

  it("ends a refused review in error with no text and nothing saved", async () => {
    streamOf([
      ...text("I can't help with that."),
      { type: "finish", finishReason: "content-filter" },
    ]);
    await startReview(target, "t", settings, "general", context);
    const run = state();
    expect(run.phase).toBe("error");
    expect(run.error).toContain("declined to review");
    expect(run.text).toBe("");
    expect(saveReview).not.toHaveBeenCalled();
  });

  it("saves a normal stop", async () => {
    streamOf([
      ...text("Looks good."),
      { type: "finish", finishReason: "stop" },
    ]);
    await startReview(target, "t", settings, "general", context);
    const run = state();
    expect(run.phase).toBe("done");
    expect(run.text).toBe("Looks good.");
    expect(saveReview).toHaveBeenCalledTimes(1);
  });
});

describe("the project a review's notice names", () => {
  const upstream: ReviewTarget = { ...target, lens: "upstream" };
  const at = (path: string) => ({ path }) as RepoOrigin;
  const STOP: Part[] = [
    ...text("Looks good."),
    { type: "finish", finishReason: "stop" },
  ];
  const REFUSED: Part[] = [{ type: "finish", finishReason: "content-filter" }];
  /** One run on `t`, the remote re-pointed to up/two while its diff loads; answers
   *  the target its one notice carries. */
  async function noticeOf(t: ReviewTarget, parts: Part[]) {
    streamOf(parts);
    await startReview(t, "t", settings, "general", {
      ...context,
      lens: t.lens,
      loadDiff: async (...args) => {
        if (vi.mocked(repoOriginPath).getMockImplementation() === answersOne)
          vi.mocked(repoOriginPath).mockImplementation(async () =>
            at("up/two"),
          );
        return context.loadDiff(...args);
      },
    });
    expect(emitNotification).toHaveBeenCalledTimes(1);
    return vi.mocked(emitNotification).mock.calls[0][0].row;
  }
  const answersOne = async () => at("up/one");

  beforeEach(() => {
    streamTextMock.mockReset();
    vi.mocked(emitNotification).mockClear();
    vi.mocked(repoOriginPath).mockReset().mockImplementation(answersOne);
    resetReview(key);
    resetReview(reviewKey(upstream));
  });

  it.each<[string, Part[]]>([
    ["review-ready", STOP],
    ["review-failed", REFUSED],
  ])("is the one upstream named at the start, on %s", async (kind, parts) => {
    const row = await noticeOf(upstream, parts);
    expect(row.kind).toBe(kind);
    expect(row.target).toEqual({
      type: "pr",
      kind: "remote",
      ref: "7",
      lens: "upstream",
      upstreamProject: "up/one",
    });
    expect(repoOriginPath).toHaveBeenCalledExactlyOnceWith("/r", "upstream");
  });

  it.each<[string, () => Promise<RepoOrigin>]>([
    ["fails", () => Promise.reject(new Error("git is locked"))],
    ["never answers", () => new Promise(() => undefined)],
    ["finds no remote", async () => at("")],
  ])("is left to the emit gate when the read %s", async (_n, answer) => {
    vi.mocked(repoOriginPath).mockImplementation(answer);
    const row = await noticeOf(upstream, STOP);
    expect(row.kind).toBe("review-ready");
    expect(row.target).not.toHaveProperty("upstreamProject");
  });

  it.each<[string, ReviewTarget]>([
    ["an origin pull request", target],
    ["a local one", { ...upstream, kind: "local", ref: "local-1" }],
  ])("isn't read for %s", async (_n, t) => {
    resetReview(reviewKey(t));
    const row = await noticeOf(t, STOP);
    expect(row.target).not.toHaveProperty("upstreamProject");
    expect(repoOriginPath).not.toHaveBeenCalled();
  });
});
