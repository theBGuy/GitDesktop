import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiSettings } from "@/lib/ai/types";
import { repoOriginPath, validateRepo } from "@/lib/git/api";
import { repoIdentityUnmemoized } from "@/lib/git/repo-identity";
import type { RepoInfo, RepoOrigin } from "@/lib/git/types";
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
  validateRepo: vi.fn(),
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
  repoIdentityUnmemoized: vi.fn(async (p: string) => p),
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

const STOP: Part[] = [
  ...text("Looks good."),
  { type: "finish", finishReason: "stop" },
];
const REFUSED: Part[] = [{ type: "finish", finishReason: "content-filter" }];

describe("the repository a review's notice names", () => {
  const A = "/a/.git";
  const local: ReviewTarget = { ...target, kind: "local", ref: "local-1" };
  /** One run on `t` whose folder is another repository's by the time it streams;
   *  answers the row its one notice carries. */
  async function rowOf(t: ReviewTarget, parts: Part[]) {
    streamTextMock.mockImplementation(() => {
      vi.mocked(repoIdentityUnmemoized).mockImplementation(
        async () => "/b/.git",
      );
      return streamResult(parts);
    });
    await startReview(t, "t", settings, "general", context);
    expect(streamTextMock).toHaveBeenCalled();
    expect(emitNotification).toHaveBeenCalledTimes(1);
    return vi.mocked(emitNotification).mock.calls[0][0].row;
  }
  const rootAt = (root: string) => async (): Promise<RepoInfo> => ({
    root,
    name: "r",
  });
  beforeEach(() => {
    streamTextMock.mockReset();
    vi.mocked(emitNotification).mockClear();
    // The folder's own root, in another slash and case.
    vi.mocked(validateRepo)
      .mockReset()
      .mockImplementation(rootAt(String.raw`\R`));
    vi.mocked(repoIdentityUnmemoized)
      .mockReset()
      .mockImplementation(async () => A);
    for (const t of [target, local]) resetReview(reviewKey(t));
  });
  afterEach(() => {
    vi.mocked(repoIdentityUnmemoized)
      .mockReset()
      .mockImplementation(async (p) => p);
  });

  it.each<[string, ReviewTarget, string, Part[]]>([
    ["a finished review", target, "review-ready", STOP],
    ["a failed one", target, "review-failed", REFUSED],
    ["a local pull request's", local, "review-ready", STOP],
  ])("is the one it began in, on %s", async (_n, t, kind, parts) => {
    const row = await rowOf(t, parts);
    expect(row.kind).toBe(kind);
    expect(row.repoId).toBe(A);
    expect(repoIdentityUnmemoized).toHaveBeenCalledExactlyOnceWith("/r");
  });

  it.each<[string, (path: string) => Promise<string>]>([
    ["fails", () => Promise.reject(new Error("git timed out"))],
    ["never answers", () => new Promise(() => undefined)],
    ["finds no repository", async () => String.raw`\R`],
  ])("is left to the emit gate when the read %s", async (_n, answer) => {
    vi.mocked(repoIdentityUnmemoized).mockImplementation(answer);
    const row = await rowOf(target, STOP);
    expect(row.kind).toBe("review-ready");
    expect(row).not.toHaveProperty("repoId");
    expect(validateRepo).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<RepoInfo>]>([
    ["is an enclosing repository's", rootAt("/")],
    ["can't be read", () => Promise.reject(new Error("git timed out"))],
  ])("is left to the emit gate when the root %s", async (_n, root) => {
    vi.mocked(validateRepo).mockImplementation(root);
    const row = await rowOf(target, STOP);
    expect(row.kind).toBe("review-ready");
    expect(row).not.toHaveProperty("repoId");
  });
});

describe("the project a review's notice names", () => {
  const upstream: ReviewTarget = { ...target, lens: "upstream" };
  const at = (path: string) => ({ path }) as RepoOrigin;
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
