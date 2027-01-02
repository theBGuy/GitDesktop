import { renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  localReviewDiff,
  remoteReviewDiff,
} from "@/features/pulls/review-diff";
import { type ReviewEvent, runAgentReview } from "@/lib/ai/agent";
import { createAiClient, runAgenticStream } from "@/lib/ai/client";
import { FORGE_DIFF_READ_LIMIT_BYTES } from "@/lib/ai/forge-diff-limit";
import { filterDiffByAiIgnore } from "@/lib/ai/ignore";
import {
  REVIEW_HEAD_UNAVAILABLE,
  REVIEW_HEAD_UNKNOWN,
  runCliStream,
  streamAi,
} from "@/lib/ai/stream";
import type { AiSettings } from "@/lib/ai/types";
import {
  forgePrDiffAt,
  forgePrHeadProof,
  forgePrView,
  gitBranchDiff,
  gitBranchTips,
  gitFetchObjects,
  gitRemoveWorktree,
  gitReviewWorktree,
  type ReviewWorktree,
} from "@/lib/git/api";
import { PR_DIFF_MOVED_RECHECK_MS, PrDiffMovedError } from "@/lib/git/queries";
import type { PrDetails } from "@/lib/git/types";
import { saveReview } from "@/lib/pulls/reviews-history";
import { queryClient } from "@/lib/query-client";
import {
  cancelReview,
  REVIEW_DIFF_UNPROVEN,
  REVIEW_HEAD_MOVING,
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
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  runAgenticStream: vi.fn(async () => undefined),
  createAiClient: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  getSecret: async () => "test-key",
  gitFetchObjects: vi.fn(async () => undefined),
  gitRemoveWorktree: vi.fn(async () => undefined),
  gitReviewWorktree: vi.fn(),
  gitBranchTips: vi.fn(),
  gitBranchDiff: vi.fn(),
  forgePrView: vi.fn(),
  forgePrDiffAt: vi.fn(),
  forgePrHeadProof: vi.fn(),
  tipOf: (await importOriginal<typeof import("@/lib/git/api")>()).tipOf,
  forgePrExternalReviews: async () => [],
  readRepoInstructions: async () => null,
}));
const mocks = vi.hoisted(() => ({
  filterDiffByAiIgnore: vi.fn(),
  toastInfo: vi.fn(),
  loadSettings: vi.fn(),
  aiExcludePatterns: vi.fn(),
  repoIdentityStrict: vi.fn(),
}));
vi.mock("@/lib/settings/api", () => ({
  loadSettings: mocks.loadSettings,
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: mocks.aiExcludePatterns,
  filterDiffByAiIgnore: mocks.filterDiffByAiIgnore,
}));
vi.mock("sonner", async (importOriginal) => {
  const real = await importOriginal<typeof import("sonner")>();
  return {
    ...real,
    toast: Object.assign(
      (...args: Parameters<typeof real.toast>) => real.toast(...args),
      real.toast,
      { info: mocks.toastInfo },
    ),
  };
});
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
  repoIdentityStrict: mocks.repoIdentityStrict,
}));

const HEAD = "0123456789abcdef0123456789abcdef01234567";
/** A pull request read naming `head`, its base branch "main" and no files. */
const prAt = (head: string | undefined) =>
  ({
    headSha: head,
    commits: [],
    files: [],
    baseRefName: "main",
    baseSha: null,
    url: "",
  }) as unknown as PrDetails;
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

/** What was let go of, asked once the steps behind a run's answer are through. */
async function released() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  return vi.mocked(gitRemoveWorktree).mock.calls;
}

beforeEach(() => {
  mocks.repoIdentityStrict.mockReset();
  mocks.repoIdentityStrict.mockImplementation(async (p: string) => p);
  mocks.loadSettings.mockReset();
  mocks.loadSettings.mockImplementation(async () => ({
    aiIgnorePatterns: [],
    globalInstructions: "",
  }));
  mocks.aiExcludePatterns.mockReset();
  mocks.aiExcludePatterns.mockImplementation(async () => []);
  vi.mocked(filterDiffByAiIgnore).mockReset();
  vi.mocked(filterDiffByAiIgnore).mockImplementation(async (a) => ({
    text: a.text,
    files: a.files,
    excludedFiles: 0,
    unreadableFiles: 0,
    unkeyableSections: 0,
  }));
  vi.mocked(toast.info).mockClear();
  vi.mocked(gitReviewWorktree).mockReset();
  vi.mocked(gitBranchTips).mockReset();
  vi.mocked(forgePrView).mockReset();
  vi.mocked(forgePrView).mockResolvedValue(prAt(HEAD));
  vi.mocked(forgePrDiffAt).mockReset();
  vi.mocked(forgePrHeadProof).mockReset();
  vi.mocked(gitBranchDiff).mockReset();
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
    expect(await released()).toStrictEqual([]);
  });

  it("runs in the prepared worktree and releases it after", async () => {
    vi.mocked(gitReviewWorktree).mockResolvedValue(WT);
    expect(await streamRun()).toBe("Looks good.");
    expect(runDir()).toBe("/wt");
    expect(await released()).toStrictEqual([["/r", "/wt"]]);
  });

  it("keeps the worktree until the agent's process has ended, not just answered", async () => {
    vi.mocked(gitReviewWorktree).mockResolvedValue(WT);
    let end = () => undefined as void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const answer = vi.mocked(runAgentReview).getMockImplementation();
    if (!answer) throw new Error("no answer to delay");
    vi.mocked(runAgentReview).mockImplementation(async (args) => {
      const outcome = await answer(args);
      await ended;
      return outcome;
    });
    expect(await streamRun()).toBe("Looks good.");
    expect(await released()).toStrictEqual([]);
    end();
    expect(await released()).toStrictEqual([["/r", "/wt"]]);
  });
});

describe("a review cancelled before its agent starts", () => {
  /** One run through `runCliStream` whose cancel flag the test flips. */
  function cancellableRun(flag: { cancelled: boolean }) {
    return runCliStream({
      ai,
      system: "s",
      prompt: "p",
      repoPath: "/r",
      headSha: HEAD,
      requireHead: true,
      setText: () => undefined,
      setStatus: () => undefined,
      registerId: () => undefined,
      isCancelled: () => flag.cancelled,
    });
  }

  it("starts no agent and releases the workspace when cancelled while it is prepared", async () => {
    const flag = { cancelled: false };
    vi.mocked(gitReviewWorktree).mockImplementation(async () => {
      flag.cancelled = true;
      return WT;
    });
    await cancellableRun(flag);
    expect(runAgentReview).not.toHaveBeenCalled();
    expect(await released()).toStrictEqual([["/r", "/wt"]]);
  });

  it("prepares no workspace when cancelled while the commit is fetched", async () => {
    const flag = { cancelled: false };
    vi.mocked(gitFetchObjects).mockImplementationOnce(async () => {
      flag.cancelled = true;
      return true;
    });
    await cancellableRun(flag);
    expect(gitReviewWorktree).not.toHaveBeenCalled();
    expect(runAgentReview).not.toHaveBeenCalled();
  });

  it("prepares nothing when cancelled before the run registered", async () => {
    await cancellableRun({ cancelled: true });
    expect(gitFetchObjects).not.toHaveBeenCalled();
    expect(gitReviewWorktree).not.toHaveBeenCalled();
    expect(runAgentReview).not.toHaveBeenCalled();
  });
});

describe("an HTTP review's tool loop with no commit", () => {
  it("stops with a message and runs no model", async () => {
    await expect(
      streamAi({
        ai: { provider: "anthropic", model: "" } as AiSettings,
        system: "s",
        prompt: "p",
        repoPath: "/r",
        requireHead: true,
        reviewTools: {},
        setText: () => undefined,
        setStatus: () => undefined,
        onCliId: () => undefined,
        onAbort: () => undefined,
      }),
    ).rejects.toThrow(REVIEW_HEAD_UNKNOWN);
    expect(runAgenticStream).not.toHaveBeenCalled();
    expect(createAiClient).not.toHaveBeenCalled();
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
/** A prepared worktree with the whole commit in it. */
const WT = { path: "/wt", leftOut: [] as string[] };
/** How a run names Codex to the worktree command. */
const CODEX = { kind: "codex", binPath: null };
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
    vi.mocked(gitReviewWorktree).mockResolvedValue(WT);
    await streamWith(codexOff, HEAD, true);
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r", HEAD, CODEX);
    expect(runDir()).toBe("/wt");
    expect(vi.mocked(runAgentReview).mock.calls[0]?.[0].repoAware).toBe(false);
    expect(await released()).toStrictEqual([["/r", "/wt"]]);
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

  it("a run without repository access prepares nothing and runs in the repository folder", async () => {
    await streamWith(claudeOff, undefined);
    expect(runDir()).toBe("/r");
    expect(gitReviewWorktree).not.toHaveBeenCalled();
  });

  it("a Claude review with repository access off does not prepare a worktree", async () => {
    await streamWith(claudeOff, HEAD, true);
    expect(runDir()).toBe("/r");
    expect(gitReviewWorktree).not.toHaveBeenCalled();
  });
});

describe("a review and the repository's own settings for its agent", () => {
  /** The arguments the one agent run was started with. */
  const runArgs = () => vi.mocked(runAgentReview).mock.calls[0]?.[0];

  const EVERY_AGENT = [
    ["claude-cli", "claude"],
    ["copilot-cli", "copilot"],
    ["opencode-cli", "opencode"],
    ["antigravity-cli", "antigravity"],
    ["codex-cli", "codex"],
  ] as const;

  it.each(EVERY_AGENT)(
    "a %s review names its agent and runs in the worktree it gets",
    async (provider, kind) => {
      vi.mocked(gitReviewWorktree).mockResolvedValue(WT);
      const cliPath = " /bin/own ";
      await streamWith({ ...antigravityOn, provider, cliPath }, HEAD, true);
      // The whole call list, so a second call fails too.
      expect(vi.mocked(gitReviewWorktree).mock.calls).toStrictEqual([
        ["/r", HEAD, { kind, binPath: "/bin/own" }],
      ]);
      expect(runDir()).toBe("/wt");
      expect(runArgs()?.atCommit).toBe(true);
      expect(runArgs()?.systemPrompt).toBe("s");
      expect(await released()).toStrictEqual([["/r", "/wt"]]);
    },
  );

  it.each(EVERY_AGENT)(
    "a %s review with nothing to prepare runs in the user's own checkout",
    async (provider) => {
      vi.mocked(gitReviewWorktree).mockResolvedValue(null);
      await streamWith({ ...antigravityOn, provider }, HEAD, true);
      expect(runDir()).toBe("/r");
      expect(runArgs()?.atCommit).toBe(true);
      expect(runArgs()?.systemPrompt).toBe("s");
      expect(await released()).toStrictEqual([]);
    },
  );

  it("an opencode review is told last which settings were left out", async () => {
    const leftOut = [".opencode", "opencode.json"];
    vi.mocked(gitReviewWorktree).mockResolvedValue({ path: "/wt", leftOut });
    const provider = "opencode-cli";
    await streamWith({ ...antigravityOn, provider }, HEAD, true);
    expect(runArgs()?.systemPrompt).toBe(
      "s\n\nGitDesktop left this repository's own opencode settings out of this copy on purpose: `.opencode`, `opencode.json`. So they are missing here, and a list of changes in this copy can show them as deleted. That is not part of the change under review. Judge changes to them from the diff. If the diff names one of their files as cut or left out for length, read it with the `read_file` tool and `ref` set to `HEAD`, if you have that tool and the change doesn't delete the file.",
    );
  });

  // The backend starts it outside a repository with settings for it, which a run
  // at a prepared commit refuses.
  it("an opencode review of the diff alone isn't at a prepared commit", async () => {
    const diffOnly = { ...claudeOff, provider: "opencode-cli" } as AiSettings;
    await streamWith(diffOnly, HEAD, true);
    expect(gitReviewWorktree).not.toHaveBeenCalled();
    expect(runDir()).toBe("/r");
    expect(runArgs()?.atCommit).toBe(false);
  });

  // Git tells `.Codex` from `.codex`, so the commit's own spelling counts.
  it.each([".codex", ".Codex"])(
    "a Codex review in a worktree is told last that %s was left out",
    async (name) => {
      const leftOut = [name];
      vi.mocked(gitReviewWorktree).mockResolvedValue({ path: "/wt", leftOut });
      await streamWith(codexOff, HEAD, true);
      expect(runArgs()?.systemPrompt).toBe(
        `s\n\nGitDesktop left this repository's own Codex settings out of this copy on purpose: \`${name}\`. So they are missing here, and \`git status\` can list their files as deleted. That is not part of the change under review. Judge changes to them from the diff. If the diff names one of their files as cut or left out for length, \`git show HEAD:<path>\` prints it as the change leaves it, unless the change deletes it.`,
      );
    },
  );

  it("a Codex review in the user's checkout is told nothing about it", async () => {
    vi.mocked(gitReviewWorktree).mockResolvedValue(null);
    await streamWith(codexOff, HEAD, true);
    expect(runDir()).toBe("/r");
    expect(runArgs()?.systemPrompt).toBe("s");
  });

  // Debug with AI and help with conflicts: they read the repository and review nothing.
  describe("a run that reviews no commit", () => {
    const COPY_NOTE =
      "You are reading a copy of this repository as of its last commit. Uncommitted changes aren't in it, and neither is a merge, rebase or other operation in progress.";

    it.each(EVERY_AGENT)(
      "asks for %s's place and reads the user's own checkout when nothing is in the way",
      async (provider, kind) => {
        vi.mocked(gitReviewWorktree).mockResolvedValue(null);
        const cliPath = " /bin/own ";
        await streamWith({ ...antigravityOn, provider, cliPath }, undefined);
        expect(vi.mocked(gitReviewWorktree).mock.calls).toStrictEqual([
          ["/r", null, { kind, binPath: "/bin/own" }],
        ]);
        expect(gitFetchObjects).not.toHaveBeenCalled();
        expect(runDir()).toBe("/r");
        expect(runArgs()?.atCommit).toBe(false);
        expect(runArgs()?.systemPrompt).toBe("s");
        expect(await released()).toStrictEqual([]);
      },
    );

    it.each([
      [
        [".opencode", "opencode.json"],
        `${COPY_NOTE} GitDesktop left these settings out of it on purpose, so a list of changes in it can show them as deleted: \`.opencode\`, \`opencode.json\`.`,
      ],
      // Settings that were never committed: the copy lacks them by itself.
      [[], COPY_NOTE],
    ])(
      "reads the copy it gets, is told what that lacks (%j) and lets go of it",
      async (leftOut, note) => {
        vi.mocked(gitReviewWorktree).mockResolvedValue({
          path: "/wt",
          leftOut,
        });
        await streamWith(
          { ...antigravityOn, provider: "opencode-cli" },
          undefined,
        );
        expect(runDir()).toBe("/wt");
        expect(runArgs()?.atCommit).toBe(true);
        expect(runArgs()?.systemPrompt).toBe(`s\n\n${note}`);
        expect(await released()).toStrictEqual([["/r", "/wt"]]);
      },
    );

    describe("while its copy is being made", () => {
      beforeEach(() => void vi.useFakeTimers());
      afterEach(() => void vi.useRealTimers());

      /** A run whose copy comes when the test says so. */
      function waiting(isCancelled: () => boolean) {
        let give: (made: ReviewWorktree | null) => void = () => undefined;
        vi.mocked(gitReviewWorktree).mockReturnValue(
          new Promise((resolve) => {
            give = resolve;
          }),
        );
        const shown: string[] = [];
        const run = runCliStream({
          ai: codexOff,
          system: "s",
          prompt: "p",
          repoPath: "/r",
          setText: () => undefined,
          setStatus: (status) => void shown.push(status),
          registerId: () => undefined,
          isCancelled,
        });
        return { give, shown, run };
      }

      it("says so only when that takes a while", async () => {
        const quick = waiting(() => false);
        await vi.advanceTimersByTimeAsync(499);
        quick.give(null);
        await quick.run;
        await vi.advanceTimersByTimeAsync(5000);
        expect(quick.shown).toStrictEqual([""]);

        const slow = waiting(() => false);
        await vi.advanceTimersByTimeAsync(500);
        expect(slow.shown).toStrictEqual(["Getting your files ready…"]);
        slow.give(WT);
        await slow.run;
        expect(slow.shown.at(-1)).toBe("");
        expect(runDir()).toBe("/r");
        expect(vi.mocked(runAgentReview).mock.calls[1]?.[0].repoPath).toBe(
          "/wt",
        );
      });

      it("a cancel ends the run at once, and a copy that comes later is let go of", async () => {
        let cancelled = false;
        const { give, run } = waiting(() => cancelled);
        await vi.advanceTimersByTimeAsync(1000);
        cancelled = true;
        await vi.advanceTimersByTimeAsync(200);
        await run;
        expect(gitRemoveWorktree).not.toHaveBeenCalled();
        give(WT);
        await vi.advanceTimersByTimeAsync(0);
        expect(gitRemoveWorktree).toHaveBeenCalledWith("/r", "/wt");
        expect(runAgentReview).not.toHaveBeenCalled();
      });

      it("a cancel doesn't wait for the project's folders to be looked up", async () => {
        mocks.repoIdentityStrict.mockReturnValue(new Promise(() => undefined));
        let cancelled = false;
        const { run } = waiting(() => cancelled);
        await vi.advanceTimersByTimeAsync(1000);
        cancelled = true;
        await vi.advanceTimersByTimeAsync(200);
        await run;
        expect(mocks.repoIdentityStrict).not.toHaveBeenCalled();
        expect(runAgentReview).not.toHaveBeenCalled();
      });

      it("a cancel during that lookup ends the run and lets go of the copy", async () => {
        mocks.repoIdentityStrict.mockReturnValue(new Promise(() => undefined));
        let cancelled = false;
        const { give, run } = waiting(() => cancelled);
        give(WT);
        await vi.advanceTimersByTimeAsync(1000);
        expect(mocks.repoIdentityStrict).toHaveBeenCalled();
        expect(gitRemoveWorktree).not.toHaveBeenCalled();
        cancelled = true;
        await vi.advanceTimersByTimeAsync(200);
        await run;
        await vi.advanceTimersByTimeAsync(0);
        expect(gitRemoveWorktree).toHaveBeenCalledWith("/r", "/wt");
        expect(runAgentReview).not.toHaveBeenCalled();
      });
    });

    it("still runs when no copy can be made, where the backend then starts it", async () => {
      vi.mocked(gitReviewWorktree).mockRejectedValue(new Error(REASON));
      await streamWith(codexOff, undefined);
      expect(runDir()).toBe("/r");
      expect(runArgs()?.atCommit).toBe(false);
      expect(runArgs()?.systemPrompt).toBe("s");
    });
  });
});

describe("the review panel, which reads the head itself", () => {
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
    vi.mocked(gitReviewWorktree).mockResolvedValue(WT);
    const run = await review(localTarget, antigravityOn, localContext);
    expect(run.phase).toBe("done");
    expect(gitBranchTips).toHaveBeenCalledWith("/r-local", ["main", "feature"]);
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r-local", TIP, {
      kind: "antigravity",
      binPath: null,
    });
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
    vi.mocked(gitReviewWorktree).mockResolvedValue(WT);
    const run = await review(remoteTarget, codexOff, remoteContext);
    expect(run.phase).toBe("done");
    expect(forgePrView).toHaveBeenCalledTimes(1);
    expect(forgePrView).toHaveBeenCalledWith("/r-remote", 9, "upstream");
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r-remote", TIP, CODEX);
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

  it("a remote review reads its head from the forge even when the view's pull request names one", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(TIP));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: "diff --git a/f b/f\n+x\n",
      headProof: "proven",
    });
    vi.mocked(gitReviewWorktree).mockResolvedValue(null);
    const run = await review(remoteTarget, codexOff, {
      ...remoteContext,
      loadDiff: (at) =>
        remoteReviewDiff("/r-remote", 9, "upstream", prAt(HEAD), at),
    });
    expect(run.phase).toBe("done");
    expect(forgePrView).toHaveBeenCalledTimes(1);
    expect(forgePrDiffAt).toHaveBeenCalledWith("/r-remote", 9, "upstream", {
      head: TIP,
      baseRef: "main",
      baseSha: null,
    });
    expect((await saved())?.headSha).toBe(TIP);
  });

  it("a review that does not read the repository still reads its head first and runs unpinned when the read fails, recording no head", async () => {
    vi.mocked(gitBranchTips).mockRejectedValue(new Error("git failed"));
    const loadDiff = vi.fn(diff);
    const run = await review(localTarget, claudeOff, {
      ...localContext,
      loadDiff,
    });
    expect(run.phase).toBe("done");
    expect(gitBranchTips).toHaveBeenCalledWith("/r-local", ["main", "feature"]);
    expect(loadDiff).toHaveBeenCalledWith(undefined, expect.any(AbortSignal));
    expect((await saved())?.headSha).toBe("");
  });
});

describe("a review's commit snapshot", () => {
  const BASE_TIP = "fedcba9876543210fedcba9876543210fedcba98";
  const NEXT = "1111111111111111111111111111111111111111";
  const LAST = "2222222222222222222222222222222222222222";
  const DIFF = "diff --git a/f b/f\n+x\n";
  const localTarget: ReviewTarget = {
    kind: "local",
    repoPath: "/r-snap-local",
    repoName: "r",
    lens: "origin",
    ref: "local-2",
  };
  const refs = { base: "main", head: "feature" };
  const localContext: ReviewContext = {
    title: "t",
    body: "",
    commitSubjects: [],
    repoPath: "/r-snap-local",
    lens: "origin",
    localRefs: refs,
    loadDiff: (at) => localReviewDiff("/r-snap-local", refs, at),
  };
  const remoteTarget: ReviewTarget = {
    kind: "remote",
    repoPath: "/r-snap",
    repoName: "r",
    lens: "origin",
    ref: "5",
  };
  const remoteContext: ReviewContext = {
    title: "t",
    body: "",
    commitSubjects: [],
    repoPath: "/r-snap",
    lens: "origin",
    loadDiff: (at) => remoteReviewDiff("/r-snap", 5, "origin", prAt(HEAD), at),
  };

  async function review(
    target: ReviewTarget,
    settings: AiSettings,
    context: ReviewContext,
  ) {
    resetReview(reviewKey(target));
    await startReview(target, "t", settings, "general", context);
    return renderHook(() => useReviewRun(target)).result.current;
  }

  async function saved() {
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalledTimes(1));
    return vi.mocked(saveReview).mock.calls[0]?.[1];
  }

  /** The heads the pinned forge diff reads named, in call order. */
  const diffHeads = () =>
    vi.mocked(forgePrDiffAt).mock.calls.map(([, , , at]) => at.head);

  beforeEach(() => {
    vi.mocked(gitBranchDiff).mockResolvedValue({
      text: DIFF,
      truncated: false,
      files: [],
      excludedFiles: 0,
      unreadableFiles: 0,
    });
    vi.mocked(gitReviewWorktree).mockResolvedValue(null);
  });

  it("a local diff reads the tip's sha, never the branch name, and the record names it", async () => {
    vi.mocked(gitBranchTips).mockResolvedValue({
      main: BASE_TIP,
      feature: TIP,
    });
    const run = await review(localTarget, codexOff, localContext);
    expect(run.phase).toBe("done");
    expect(gitBranchDiff).toHaveBeenCalledWith(
      "/r-snap-local",
      `${BASE_TIP}^{commit}`,
      `${TIP}^{commit}`,
      200000,
    );
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r-snap-local", TIP, CODEX);
    expect((await saved())?.headSha).toBe(TIP);
  });

  it("a local base the tips read omits keeps its name", async () => {
    vi.mocked(gitBranchTips).mockResolvedValue({ feature: TIP });
    await review(localTarget, codexOff, localContext);
    expect(gitBranchDiff).toHaveBeenCalledWith(
      "/r-snap-local",
      "main",
      `${TIP}^{commit}`,
      200000,
    );
  });

  it("a remote pull request whose head proof names the read head reads its diff once and records that head", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "unproven",
    });
    vi.mocked(forgePrHeadProof).mockResolvedValue("proven");
    const run = await review(remoteTarget, codexOff, remoteContext);
    expect(run.phase).toBe("done");
    expect(diffHeads()).toEqual([NEXT]);
    expect(forgePrView).toHaveBeenCalledTimes(1);
    expect(forgePrHeadProof).toHaveBeenCalledTimes(1);
    expect((await saved())?.headSha).toBe(NEXT);
  });

  it("a diff no read proves twice stops the review with a message", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "unproven",
    });
    vi.mocked(forgePrHeadProof).mockRejectedValue(new Error("offline"));
    const run = await review(remoteTarget, claudeOff, remoteContext);
    expect(run.phase).toBe("error");
    expect(run.error).toBe(REVIEW_DIFF_UNPROVEN);
    expect(diffHeads()).toEqual([NEXT, NEXT]);
    expect(forgePrHeadProof).toHaveBeenCalledTimes(2);
    expect(runAgentReview).not.toHaveBeenCalled();
    expect(saveReview).not.toHaveBeenCalled();
  });

  it("a diff the second read proves runs at the read head", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    vi.mocked(forgePrDiffAt)
      .mockResolvedValueOnce({ diff: "", headProof: "unproven" })
      .mockResolvedValue({ diff: DIFF, headProof: "proven" });
    vi.mocked(forgePrHeadProof).mockResolvedValue("unproven");
    const run = await review(remoteTarget, codexOff, remoteContext);
    expect(run.phase).toBe("done");
    expect(diffHeads()).toEqual([NEXT, NEXT]);
    expect(forgePrHeadProof).toHaveBeenCalledTimes(1);
    expect((await saved())?.headSha).toBe(NEXT);
  });

  it("a remote pull request that moves once is read again at its new head, which the record names", async () => {
    vi.mocked(forgePrView)
      .mockResolvedValueOnce(prAt(NEXT))
      .mockResolvedValue(prAt(LAST));
    vi.mocked(forgePrDiffAt)
      .mockResolvedValueOnce({ diff: "", headProof: "moved" })
      .mockResolvedValue({ diff: DIFF, headProof: "proven" });
    const run = await review(remoteTarget, codexOff, remoteContext);
    expect(run.phase).toBe("done");
    expect(diffHeads()).toEqual([NEXT, LAST]);
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r-snap", LAST, CODEX);
    expect((await saved())?.headSha).toBe(LAST);
  });

  it("a remote pull request that keeps moving stops the review with a message", async () => {
    vi.mocked(forgePrView)
      .mockResolvedValueOnce(prAt(NEXT))
      .mockResolvedValue(prAt(LAST));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: "",
      headProof: "moved",
    });
    const run = await review(remoteTarget, claudeOff, remoteContext);
    expect(run.phase).toBe("error");
    expect(run.error).toBe(REVIEW_HEAD_MOVING);
    expect(runAgentReview).not.toHaveBeenCalled();
    expect(saveReview).not.toHaveBeenCalled();
  });

  it("a diff read that throws the moved error counts as a move", async () => {
    vi.mocked(forgePrView)
      .mockResolvedValueOnce(prAt(NEXT))
      .mockResolvedValue(prAt(LAST));
    const loadDiff = vi
      .fn<ReviewContext["loadDiff"]>()
      .mockRejectedValueOnce(new PrDiffMovedError())
      .mockResolvedValue({ text: DIFF, truncated: false, files: [] });
    const run = await review(remoteTarget, codexOff, {
      ...remoteContext,
      loadDiff,
    });
    expect(run.phase).toBe("done");
    expect(loadDiff.mock.calls.map(([at]) => at?.head)).toEqual([NEXT, LAST]);
    expect((await saved())?.headSha).toBe(LAST);
  });

  it("a cancel during the first head read starts no diff read", async () => {
    let answer: (tips: Record<string, string>) => void = () => undefined;
    vi.mocked(gitBranchTips).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    resetReview(reviewKey(localTarget));
    const run = startReview(
      localTarget,
      "t",
      codexOff,
      "general",
      localContext,
    );
    await vi.waitFor(() => expect(gitBranchTips).toHaveBeenCalled());
    cancelReview(reviewKey(localTarget));
    answer({ main: BASE_TIP, feature: TIP });
    await run;
    expect(gitBranchDiff).not.toHaveBeenCalled();
    expect(runAgentReview).not.toHaveBeenCalled();
  });
});

describe("a panel review cancelled during its forge reads", () => {
  const NEXT = "1111111111111111111111111111111111111111";
  const LAST = "2222222222222222222222222222222222222222";
  const DIFF = "diff --git a/f b/f\n+x\n";
  const target = (ref: string): ReviewTarget => ({
    kind: "remote",
    repoPath: "/r-cancel",
    repoName: "r",
    lens: "origin",
    ref,
  });

  /** Every read the block holds, rejected in cleanup if still open. */
  let holds: { reject: (e: unknown) => void }[] = [];
  let runs: Promise<void>[] = [];
  let keys: string[] = [];

  /** A read the test answers itself; `started` resolves once it is called. */
  function held<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    holds.push({ reject });
    const call = () => {
      markStarted();
      return promise;
    };
    return { resolve, started, call };
  }

  /** Lets every settled promise run on without moving the fake clock. */
  const flush = () => vi.advanceTimersByTimeAsync(0);

  /** Starts a review on `ref` through the real remote diff builder, and
   *  reports whether its run has settled. */
  function start(ref = "5") {
    const loadDiff = vi.fn<ReviewContext["loadDiff"]>((at, signal) =>
      remoteReviewDiff("/r-cancel", 5, "origin", prAt(HEAD), at, signal),
    );
    const t = target(ref);
    const key = reviewKey(t);
    resetReview(key);
    keys.push(key);
    const state = { settled: false };
    const run = startReview(t, "t", claudeOff, "general", {
      title: "t",
      body: "",
      commitSubjects: [],
      repoPath: "/r-cancel",
      lens: "origin",
      loadDiff,
    }).finally(() => {
      state.settled = true;
    });
    runs.push(run);
    return { key, loadDiff, state, phase: () => phaseOf(t) };
  }

  /** The run's phase, read from a hook unmounted once read. */
  const phaseOf = (t: ReviewTarget) => {
    const { result, unmount } = renderHook(() => useReviewRun(t));
    const { phase } = result.current;
    unmount();
    return phase;
  };

  /** Cancels, then lets the run settle with the clock un-advanced and every
   *  held read unanswered. */
  async function cancelAndSettle(run: ReturnType<typeof start>) {
    cancelReview(run.key);
    await flush();
    expect(run.state.settled).toBe(true);
    expect(run.phase()).toBe("cancelled");
  }

  /** The signal the run handed its diff load on call `i`. */
  const signalOf = (run: ReturnType<typeof start>, i = 0) =>
    run.loadDiff.mock.calls[i]?.[1];

  beforeEach(() => {
    vi.useFakeTimers();
    holds = [];
    runs = [];
    keys = [];
    vi.mocked(gitReviewWorktree).mockResolvedValue(null);
  });

  afterEach(async () => {
    for (const key of keys) cancelReview(key);
    for (const h of holds) h.reject(new Error("cleanup"));
    // Past any wait a failing case left armed, so every run settles.
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS * 2);
    await Promise.allSettled(runs);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("settles at once when cancelled during its first head read", async () => {
    const view = held<PrDetails>();
    vi.mocked(forgePrView).mockImplementationOnce(view.call);
    const run = start();
    await view.started;
    await cancelAndSettle(run);
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS * 2);
    view.resolve(prAt(NEXT));
    await flush();
    expect(run.loadDiff).not.toHaveBeenCalled();
    expect(forgePrDiffAt).not.toHaveBeenCalled();
  });

  it("settles at once when cancelled during its diff read, and reads no proof", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    const read = held<Awaited<ReturnType<typeof forgePrDiffAt>>>();
    vi.mocked(forgePrDiffAt).mockImplementationOnce(read.call);
    const run = start();
    await read.started;
    expect(signalOf(run)).toBeInstanceOf(AbortSignal);
    await cancelAndSettle(run);
    expect(signalOf(run)?.aborted).toBe(true);
    read.resolve({ diff: DIFF, headProof: "unproven" });
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS * 2);
    expect(forgePrHeadProof).not.toHaveBeenCalled();
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
  });

  it("settles at once when cancelled during its head proof read", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "unproven",
    });
    const proof = held<Awaited<ReturnType<typeof forgePrHeadProof>>>();
    vi.mocked(forgePrHeadProof).mockImplementationOnce(proof.call);
    const run = start();
    await proof.started;
    await cancelAndSettle(run);
    proof.resolve("unproven");
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS * 2);
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
    expect(forgePrHeadProof).toHaveBeenCalledTimes(1);
  });

  it("settles at once when cancelled during the wait after an unproven diff", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "unproven",
    });
    vi.mocked(forgePrHeadProof).mockResolvedValue("unproven");
    const run = start();
    await flush();
    expect(forgePrHeadProof).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await cancelAndSettle(run);
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS * 2);
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
  });

  it("settles at once when cancelled during the wait after a moved diff", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "moved",
    });
    const run = start();
    await flush();
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await cancelAndSettle(run);
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS * 2);
    expect(forgePrView).toHaveBeenCalledTimes(1);
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
  });

  it("settles at once when cancelled during the head read after a moved diff", async () => {
    const reread = held<PrDetails>();
    vi.mocked(forgePrView)
      .mockResolvedValueOnce(prAt(NEXT))
      .mockImplementationOnce(reread.call);
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "moved",
    });
    const run = start();
    await flush();
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS);
    await reread.started;
    await cancelAndSettle(run);
    reread.resolve(prAt(LAST));
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS * 2);
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
  });

  it("hands the unpinned diff load a signal, and settles at once when cancelled during it", async () => {
    vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
    const read = held<never>();
    vi.spyOn(queryClient, "ensureQueryData").mockImplementationOnce(read.call);
    const run = start();
    await read.started;
    expect(run.loadDiff).toHaveBeenCalledWith(
      undefined,
      expect.any(AbortSignal),
    );
    await cancelAndSettle(run);
    expect(signalOf(run)?.aborted).toBe(true);
  });

  it("settles at once when cancelled during its settings read", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "proven",
    });
    const settings = held<{ aiIgnorePatterns: string[] }>();
    mocks.loadSettings.mockImplementationOnce(settings.call);
    const run = start();
    await settings.started;
    await flush();
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
    await cancelAndSettle(run);
    settings.resolve({ aiIgnorePatterns: [] });
    await flush();
    expect(mocks.aiExcludePatterns).not.toHaveBeenCalled();
    expect(filterDiffByAiIgnore).not.toHaveBeenCalled();
  });

  it("settles at once when cancelled during its ignore-pattern read", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "proven",
    });
    const patterns = held<string[]>();
    mocks.aiExcludePatterns.mockImplementationOnce(patterns.call);
    const run = start();
    await patterns.started;
    await cancelAndSettle(run);
    patterns.resolve([]);
    await flush();
    expect(filterDiffByAiIgnore).not.toHaveBeenCalled();
  });

  it("hands its lane slot to the first queued review when a running one is cancelled", async () => {
    vi.mocked(forgePrView).mockResolvedValue(prAt(NEXT));
    vi.mocked(forgePrDiffAt).mockImplementation(() =>
      held<Awaited<ReturnType<typeof forgePrDiffAt>>>().call(),
    );
    // More reviews than the local lane's largest cap, so one always waits.
    const all = Array.from({ length: 9 }, (_, i) => start(String(i + 1)));
    await flush();
    const queued = all.filter((r) => r.phase() === "queued");
    const running = all.filter((r) => r.phase() === "running");
    expect(queued.length).toBeGreaterThan(0);
    expect(forgePrDiffAt).toHaveBeenCalledTimes(running.length);
    await cancelAndSettle(running[0]);
    expect(queued[0].phase()).toBe("running");
    expect(forgePrDiffAt).toHaveBeenCalledTimes(running.length + 1);
  });
});

describe("a panel review whose diff the ignore filter empties", () => {
  const DIFF = "diff --git a/f b/f\n+x\n";
  const CUT =
    "Nothing to review — the diff reached the size limit for what a review reads, and the part within that limit has no reviewable changes.";
  const EXCLUDED =
    "Every changed file matches your AI ignore patterns — nothing to review.";
  const refs = { base: "main", head: "feature" };
  const localTarget: ReviewTarget = {
    kind: "local",
    repoPath: "/r-cut-local",
    repoName: "r",
    lens: "origin",
    ref: "local-cut",
  };
  const localContext: ReviewContext = {
    title: "t",
    body: "",
    commitSubjects: [],
    repoPath: "/r-cut-local",
    lens: "origin",
    localRefs: refs,
    loadDiff: (at, signal) => localReviewDiff("/r-cut-local", refs, at, signal),
  };
  const remoteTarget: ReviewTarget = {
    kind: "remote",
    repoPath: "/r-cut",
    repoName: "r",
    lens: "origin",
    ref: "6",
  };
  const later = { path: "later.ts", additions: 1, deletions: 0 };
  const remoteContext: ReviewContext = {
    title: "t",
    body: "",
    commitSubjects: [],
    repoPath: "/r-cut",
    lens: "origin",
    loadDiff: (at, signal) =>
      remoteReviewDiff(
        "/r-cut",
        6,
        "origin",
        { ...prAt(HEAD), files: [later] } as PrDetails,
        at,
        signal,
      ),
  };
  /** A filter answer with nothing left and every hidden file a pattern match. */
  const allExcluded = {
    text: "",
    files: [],
    excludedFiles: 1,
    unreadableFiles: 0,
    unkeyableSections: 0,
  };

  /** One local review of a diff the read flagged cut or not. */
  async function localReview(truncated: boolean) {
    vi.mocked(gitBranchDiff).mockResolvedValue({
      text: DIFF,
      truncated,
      files: [],
      excludedFiles: 0,
      unreadableFiles: 0,
    });
    resetReview(reviewKey(localTarget));
    await startReview(localTarget, "t", codexOff, "general", localContext);
    return renderHook(() => useReviewRun(localTarget)).result.current;
  }

  beforeEach(() => {
    vi.mocked(gitBranchTips).mockResolvedValue({ main: TIP, feature: HEAD });
    vi.mocked(gitReviewWorktree).mockResolvedValue(null);
  });

  it("a cancel during the filter read ends the run before the filter answers", async () => {
    let answer: (value: typeof allExcluded) => void = () => undefined;
    vi.mocked(filterDiffByAiIgnore).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    vi.mocked(gitBranchDiff).mockResolvedValue({
      text: DIFF,
      truncated: false,
      files: [],
      excludedFiles: 0,
      unreadableFiles: 0,
    });
    resetReview(reviewKey(localTarget));
    const state = { settled: false };
    const run = startReview(
      localTarget,
      "t",
      codexOff,
      "general",
      localContext,
    ).finally(() => {
      state.settled = true;
    });
    try {
      await vi.waitFor(() => expect(filterDiffByAiIgnore).toHaveBeenCalled());
      cancelReview(reviewKey(localTarget));
      await vi.waitFor(() => expect(state.settled).toBe(true));
      const entry = renderHook(() => useReviewRun(localTarget)).result.current;
      expect(entry.phase).toBe("cancelled");
      expect(entry.error).toBeFalsy();
      expect(runAgentReview).not.toHaveBeenCalled();
      expect(toast.info).not.toHaveBeenCalled();
    } finally {
      cancelReview(reviewKey(localTarget));
      answer(allExcluded);
      await run;
    }
  });

  it("a cut local diff the filter empties names the read limit and starts no agent", async () => {
    vi.mocked(filterDiffByAiIgnore).mockResolvedValue(allExcluded);
    await localReview(true);
    expect(toast.info).toHaveBeenCalledWith(CUT);
    expect(runAgentReview).not.toHaveBeenCalled();
    expect(saveReview).not.toHaveBeenCalled();
  });

  it("a cut remote diff the filter empties names the read limit though file rows survive", async () => {
    const SHORT = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n";
    vi.mocked(forgePrView).mockResolvedValue({
      ...prAt(HEAD),
      files: [later],
    } as PrDetails);
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: SHORT + "x".repeat(FORGE_DIFF_READ_LIMIT_BYTES - SHORT.length),
      headProof: "proven",
    });
    vi.mocked(filterDiffByAiIgnore).mockImplementation(async (a) => ({
      ...allExcluded,
      files: a.files,
    }));
    resetReview(reviewKey(remoteTarget));
    await startReview(remoteTarget, "t", codexOff, "general", remoteContext);
    expect(vi.mocked(filterDiffByAiIgnore).mock.calls[0]?.[0].files).toEqual([
      expect.objectContaining({ path: "later.ts" }),
    ]);
    expect(toast.info).toHaveBeenCalledWith(CUT);
    expect(runAgentReview).not.toHaveBeenCalled();
  });

  it("an uncut diff the patterns empty still says every file matched", async () => {
    vi.mocked(filterDiffByAiIgnore).mockResolvedValue(allExcluded);
    await localReview(false);
    expect(toast.info).toHaveBeenCalledWith(EXCLUDED);
    expect(toast.info).not.toHaveBeenCalledWith(CUT);
    expect(runAgentReview).not.toHaveBeenCalled();
  });

  it("a cut diff with reviewable text left still runs", async () => {
    const run = await localReview(true);
    expect(run.phase).toBe("done");
    expect(runAgentReview).toHaveBeenCalledTimes(1);
    expect(toast.info).not.toHaveBeenCalledWith(CUT);
  });
});
