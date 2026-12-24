import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiSettings } from "@/lib/ai/types";
import { useAutomationResults } from "@/lib/automations/results";
import {
  type AutomationEvent,
  triggerAutomations,
} from "@/lib/automations/runner";
import { repoIdentityStrict } from "@/lib/git/repo-identity";
import { saveReview } from "@/lib/pulls/reviews-history";
import { type Part, streamResult, text } from "./ai-stream-parts";
import { holdHome, learnHome, settled } from "./learn-home";

const streamTextMock = vi.hoisted(() => vi.fn());
/** The comments written to the local pull request. */
const posted = vi.hoisted((): string[] => []);
const ai = { provider: "openai", model: "m" } as AiSettings;

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  streamText: streamTextMock,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/ai/model-factory", () => ({ createModel: () => ({}) }));
vi.mock("@/lib/git/api", () => ({
  getSecret: async () => "test-key",
  gitCommitDiff: async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: false,
    files: [],
  }),
  gitBranchTips: async () => [],
  gitBranchDiff: async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: false,
    files: [],
  }),
  forgeStatus: async () => {
    throw new Error("no forge");
  },
  forgePrExternalReviews: async () => [],
  readRepoInstructions: async () => null,
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  reloadLocalPrs: async () => undefined,
  listLocalPrs: async () => [{ id: "lp-1", title: "Local PR" }],
  updateLocalPr: async (
    _repo: string,
    _id: string,
    update: (cur: { comments: { body: string }[] }) => {
      comments: { body: string }[];
    },
  ) => {
    for (const { body } of update({ comments: [] }).comments) posted.push(body);
  },
}));
vi.mock("@/lib/settings/api", () => ({
  loadSettings: async () => ({
    hideAi: false,
    reviewAi: ai,
    aiIgnorePatterns: [],
    globalInstructions: "",
  }),
  effectiveReviewAi: () => ai,
}));
vi.mock("@/lib/automations/store", () => ({
  loadAutomations: async () => ({
    schemaVersion: 2,
    lifecycles: {
      commit: { actions: { general: { enabled: true } } },
      "pr-open": { actions: { general: { enabled: true } } },
    },
    repos: {},
  }),
  repoAutomationsFor: async () => undefined,
}));
vi.mock("@/lib/automations/history", () => ({
  recordAutomationActivity: async () => "entry",
  updateAutomationActivity: async () => undefined,
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: async () => true,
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
  listReviews: async () => [],
  saveReview: vi.fn(async () => undefined),
}));
vi.mock("@/lib/automations/dismissals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automations/dismissals")>()),
  getDismissedHeadMap: async () => ({}),
  clearDismissedHead: async () => undefined,
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: vi.fn(async (p: string) => p),
}));

const streamOf = (parts: Part[]) =>
  streamTextMock.mockReturnValue(streamResult(parts));

const event = {
  kind: "commit" as const,
  repoPath: "/r",
  hash: "abcdef1234567",
  title: "t",
  branch: "main",
};

async function settle(run: AutomationEvent = event) {
  triggerAutomations(run);
  await vi.waitFor(() => {
    const done =
      vi.mocked(toast.error).mock.calls.length +
      vi.mocked(toast.success).mock.calls.length;
    expect(done).toBeGreaterThan(0);
  });
}

describe("automation review over an API provider", () => {
  const add = vi.fn(async () => undefined);
  beforeEach(() => {
    streamTextMock.mockReset();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    vi.mocked(saveReview).mockClear();
    add.mockClear();
    posted.length = 0;
    useAutomationResults.setState({ add });
  });

  it("fails a refused run and delivers or persists nothing", async () => {
    streamOf([
      ...text("I can't help with that."),
      { type: "finish", finishReason: "content-filter" },
    ]);
    await settle();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0][0]).toContain(
      "declined to review",
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(saveReview).not.toHaveBeenCalled();
  });

  it("delivers a normal stop", async () => {
    streamOf([
      ...text("Looks good."),
      { type: "finish", finishReason: "stop" },
    ]);
    await settle();
    expect(toast.error).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("posts and saves a review without the user's folders", async () => {
    streamOf([
      ...text("See [a](C:/Work/shop/src/a.ts#L5) and "),
      ...text("`C:/Work/shop/src/b.ts`."),
      { type: "finish", finishReason: "stop" },
    ]);
    await settle({
      kind: "pr-open",
      repoPath: "C:/Work/shop",
      target: { type: "local", id: "lp-1" },
      title: "Local PR",
      body: "",
      base: "main",
      head: "topic",
      headSha: "feedface12345678",
      commitSubjects: [],
    });
    expect(toast.error).not.toHaveBeenCalled();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("See a:5 and `src/b.ts`.");
    expect(posted[0]).not.toContain("C:/Work");
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalledTimes(1));
    const [, saved] = vi.mocked(saveReview).mock.calls[0];
    expect(saved.text).toBe("See a:5 and `src/b.ts`.");
  });

  it("posts no home folder of a path with mixed separators", async () => {
    await learnHome("C:/Users/jo");
    streamOf([
      ...text("See `C:/Users/jo\\_work\\src\\a.ts`."),
      { type: "finish", finishReason: "stop" },
    ]);
    await settle();
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "See `~\\_work\\src\\a.ts`." }),
    );
  });

  it("asks the model once the user's folders are known", async () => {
    const home = await holdHome();
    streamOf([
      ...text("See C:/Users/jo/a.ts."),
      { type: "finish", finishReason: "stop" },
    ]);
    const done = settle();
    await settled();
    expect(repoIdentityStrict).toHaveBeenCalledWith("/r");
    expect(streamTextMock).not.toHaveBeenCalled();
    await home.known("C:/Users/jo");
    await done;
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "See ~/a.ts." }),
    );
  });

  it("runs as before when neither lookup answers", async () => {
    const home = await holdHome();
    vi.mocked(repoIdentityStrict).mockRejectedValueOnce(new Error("no git"));
    streamOf([
      ...text("Looks good."),
      { type: "finish", finishReason: "stop" },
    ]);
    const done = settle();
    await home.fail();
    await done;
    expect(toast.error).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("blurs the toast's View before it opens the result", async () => {
    streamOf([
      ...text("Looks good."),
      { type: "finish", finishReason: "stop" },
    ]);
    await settle();
    // `add` is typed without parameters; the runner hands it the result.
    const calls = add.mock.calls as unknown as [{ id: string }][];
    const stored = calls[0]?.[0];
    const options = vi.mocked(toast.success).mock.calls[0]?.[1];
    const action = options?.action as
      | { label: string; onClick: (event: unknown) => void }
      | undefined;
    if (!stored || !action) throw new Error("no delivered result or action");
    expect(action.label).toBe("View");

    // sonner refocuses the pre-toast element when focus leaves the toast, so
    // the blur has to land before the viewer opens.
    const order: string[] = [];
    const stop = useAutomationResults.subscribe((s, prev) => {
      if (s.openId !== prev.openId) order.push(`open:${s.openId}`);
    });
    try {
      action.onClick({ currentTarget: { blur: () => order.push("blur") } });
    } finally {
      stop();
      useAutomationResults.setState({ openId: null });
    }
    expect(order).toEqual(["blur", `open:${stored.id}`]);
  });
});
