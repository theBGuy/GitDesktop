import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgentReview } from "@/lib/ai/agent";
import { REVIEWER_WARNINGS_LEAD } from "@/lib/ai/comment-branding";
import { REVIEW_HEAD_UNAVAILABLE, runCliStream } from "@/lib/ai/stream";
import type { AiSettings } from "@/lib/ai/types";
import {
  type AutomationRunResult,
  useAutomationResults,
} from "@/lib/automations/results";
import { runAutomationNow, triggerAutomations } from "@/lib/automations/runner";
import { forgePrComment, gitReviewWorktree } from "@/lib/git/api";
import type { ForgeStatus } from "@/lib/git/types";
import { emitNotification } from "@/lib/notifications/emit";
import type { LocalPr } from "@/lib/pulls/local";
import type { PersistedReview } from "@/lib/pulls/reviews-history";
import { saveReview } from "@/lib/pulls/reviews-history";
import { queryClient } from "@/lib/query-client";
import { useConfirm } from "@/lib/stores/confirm";
import { unmockedCommands } from "./setup";

// An automated CLI review whose run sent warnings: every delivery arm discloses
// them, and the history record keeps them in the order they arrived.

const FIRST = "A step was denied.";
// Markdown an untrusted notice may carry: a link, a bare URL, an unpaired backtick
// before a mention, and an underscore.
const SECOND =
  "A command was blocked: see [docs](https://x.example/d), https://y.example ` then @alice in snake_case.";
/** SECOND as the warnings line shows it, inside the line's one code span. */
const SECOND_SHOWN =
  "A command was blocked: see docs(https://x.example/d), https://y.example then @alice in snake_case.";
const LOCAL_HEAD = "feedface12345678";

const h = vi.hoisted(() => ({
  ai: {} as AiSettings,
  notices: [] as string[],
  commands: [] as string[],
  strays: [] as string[],
  localBodies: [] as string[],
  realRunCliStream: null as null | ((...a: never[]) => Promise<void>),
}));

vi.mock("@/lib/ai/stream", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/ai/stream")>();
  h.realRunCliStream = real.runCliStream as never;
  return { ...real, runCliStream: vi.fn() };
});
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentReview: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  getSecret: async () => "test-key",
  forgeStatus: async () => {
    throw new Error("no forge");
  },
  forgePrView: async () => ({
    state: "OPEN",
    title: "Fix",
    baseRefName: "main",
    headRefName: "feat",
    body: "",
    headSha: "abc1234567",
    commits: [],
    commitsUnknown: false,
  }),
  forgePrPoll: async () => [],
  forgePrDiff: async () =>
    "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n",
  forgePrComment: vi.fn(async () => ({ failedAttachments: [] })),
  forgePrExternalReviews: async () => [],
  readRepoInstructions: async () => null,
  gitBranchTips: async (_repo: string, heads: string[]) =>
    heads.includes("lp-head") ? { "lp-head": LOCAL_HEAD } : {},
  gitBranches: async () => [],
  gitBranchDiff: async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: false,
    files: [{ path: "f", added: 1, deleted: 0, isBinary: false }],
  }),
  gitCommitDiff: async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: false,
    files: [{ path: "f", added: 1, deleted: 0, isBinary: false }],
  }),
  gitFetchObjects: async () => undefined,
  gitRemoveWorktree: async () => undefined,
  gitReviewWorktree: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  reloadLocalPrs: async () => undefined,
  listLocalPrs: async () => [
    {
      id: "lp-1",
      head: "lp-head",
      base: "main",
      title: "Local PR",
      body: "",
      status: "open",
      comments: [],
    } as unknown as LocalPr,
  ],
  updateLocalPr: async (
    _repo: string,
    _id: string,
    update: (cur: LocalPr) => LocalPr,
  ) => {
    const next = update({ comments: [] } as unknown as LocalPr);
    for (const c of next.comments) h.localBodies.push(c.body);
  },
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: async () => ({
    hideAi: false,
    reviewAi: h.ai,
    aiIgnorePatterns: [],
    globalInstructions: "",
  }),
  effectiveReviewAi: () => h.ai,
}));
vi.mock("@/lib/automations/store", async (importOriginal) => {
  const config = {
    schemaVersion: 2,
    lifecycles: {
      "pr-sync": { actions: { general: { enabled: true } } },
      commit: { actions: { general: { enabled: true } } },
    },
    repos: {},
  };
  return {
    ...(await importOriginal<typeof import("@/lib/automations/store")>()),
    loadAutomations: async () => config,
    loadAutomationsFresh: async () => config,
    repoAutomationsFor: async () => undefined,
  };
});
vi.mock("@/lib/automations/history", () => ({
  recordAutomationActivity: async () => "entry",
  updateAutomationActivity: async () => undefined,
}));
vi.mock("@/lib/stores/reviews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/reviews")>()),
  hasLiveAutomationRun: async () => false,
}));
// The runner calls the claim commands directly, so there is no api function to mock.
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: async (cmd: string) => {
    h.commands.push(cmd);
    switch (cmd) {
      case "claim_automation_run":
        return true;
      case "release_automation_claim":
      case "touch_automation_claim":
        return undefined;
      default:
        h.strays.push(cmd);
        throw new Error(`unexpected command ${cmd}`);
    }
  },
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
}));

const addResult = vi.fn(async (_r: AutomationRunResult) => undefined);
const WARNING_LINE = `_${REVIEWER_WARNINGS_LEAD}\`${FIRST} ${SECOND_SHOWN}\`_`;

/** The body of the one remote comment posted. */
function remoteBody(): string {
  expect(forgePrComment).toHaveBeenCalledTimes(1);
  const args: unknown[] = vi.mocked(forgePrComment).mock.calls[0] ?? [];
  const body = args.find(
    (a): a is string => typeof a === "string" && a.includes("Posted by"),
  );
  if (body === undefined) throw new Error("no comment body was posted");
  return body;
}

/** The record the one history save wrote. */
function savedRecord(): PersistedReview {
  expect(saveReview).toHaveBeenCalledTimes(1);
  const record = vi.mocked(saveReview).mock.calls[0]?.[1];
  if (!record) throw new Error("no review was saved");
  return record;
}

/** The notification the delivery emitted for an inbox row of `kind`. */
const posted = (kind: string) =>
  vi
    .mocked(emitNotification)
    .mock.calls.map(([n]) => n)
    .find((n) => n.row.kind === kind);

/** The inbox row the delivery emitted. */
const postedRow = (kind: string) => posted(kind)?.row;

/** The OS notification's title the delivery emitted. */
const osTitle = (kind: string) => posted(kind)?.os?.title;

/** Waits until the run toasted its outcome, failing on an error toast. */
async function settled() {
  await vi.waitFor(
    () => {
      expect(vi.mocked(toast.error).mock.calls).toEqual([]);
      const done =
        vi.mocked(toast.success).mock.calls.length +
        vi.mocked(toast.warning).mock.calls.length;
      expect(done).toBeGreaterThan(0);
    },
    { timeout: 4000 },
  );
}

function runRemote(repo: string) {
  queryClient.setQueryData(["repo", repo, "forge-status"], {
    provider: "github",
  } as ForgeStatus);
  runAutomationNow(repo, { kind: "remote", number: 12 });
}

beforeEach(() => {
  h.ai = {
    provider: "claude-cli",
    model: "m",
    cliRepoAware: false,
  } as AiSettings;
  h.notices = [FIRST, SECOND, FIRST];
  h.commands = [];
  h.localBodies = [];
  vi.mocked(runCliStream).mockReset();
  vi.mocked(runCliStream).mockImplementation(async (args) => {
    for (const n of h.notices) args.onNotice?.(n);
    args.setText("Looks good.");
  });
  vi.mocked(runAgentReview).mockReset();
  vi.mocked(gitReviewWorktree).mockReset();
  for (const fn of [toast.success, toast.error, toast.info, toast.warning])
    vi.mocked(fn).mockClear();
  vi.mocked(forgePrComment).mockClear();
  vi.mocked(emitNotification).mockClear();
  vi.mocked(saveReview).mockClear();
  addResult.mockClear();
  useAutomationResults.setState({ add: addResult });
  useConfirm.setState({ ask: vi.fn(async () => true) });
  queryClient.clear();
});

describe("an automated review that sent warnings", () => {
  it("posts a remote comment with one warnings line naming each warning once", async () => {
    runRemote("/r-remote");
    await settled();
    const lines = remoteBody()
      .split("\n")
      .filter((l) => l.includes(REVIEWER_WARNINGS_LEAD));
    expect(lines).toEqual([WARNING_LINE]);
    expect(toast.warning).toHaveBeenCalledWith(
      "AI review posted on #12 with warnings",
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(postedRow("review-posted")).toMatchObject({
      tone: "warning",
      title: "AI review posted on #12 with warnings",
    });
    expect(osTitle("review-posted")).toBe(
      "AI review posted on #12 with warnings",
    );
  });

  it("saves the warnings on the history record in the order they arrived", async () => {
    runRemote("/r-history");
    await settled();
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
    expect(savedRecord().notices).toEqual([FIRST, SECOND]);
  });

  it("adds a local comment with the same warnings line", async () => {
    runAutomationNow("/r-local", { kind: "local", id: "lp-1" });
    await settled();
    expect(h.localBodies).toHaveLength(1);
    const lines = (h.localBodies[0] ?? "")
      .split("\n")
      .filter((l) => l.includes(REVIEWER_WARNINGS_LEAD));
    expect(lines).toEqual([WARNING_LINE]);
    expect(toast.warning).toHaveBeenCalledWith(
      'AI review added to "Local PR" with warnings',
    );
    expect(postedRow("review-posted")?.tone).toBe("warning");
    expect(osTitle("review-posted")).toBe("AI review finished with warnings");
  });

  it("stores the warnings on a commit review's result", async () => {
    triggerAutomations({
      kind: "commit",
      repoPath: "/r-commit",
      hash: "abcdef1234567",
      title: "t",
      branch: "main",
    });
    await settled();
    expect(addResult).toHaveBeenCalledTimes(1);
    expect(addResult.mock.calls[0]?.[0].notices).toEqual([FIRST, SECOND]);
    expect(vi.mocked(toast.warning).mock.calls[0]?.[0]).toBe(
      "AI review of abcdef1 ready with warnings",
    );
    expect(postedRow("review-ready")?.tone).toBe("warning");
    expect(osTitle("review-ready")).toBe("AI review ready with warnings");
  });
});

describe("an automated review that sent warnings, then timed out", () => {
  /** A run that sends the warnings, streams some findings, then hits its deadline. */
  function timeOutAfterWarnings() {
    vi.mocked(runCliStream).mockImplementation(async (args) => {
      for (const n of h.notices) args.onNotice?.(n);
      args.setText("Partial findings.");
      args.onTimedOut?.();
      throw new Error("The review timed out.");
    });
  }

  /** Waits until the run toasted its failure. */
  const failed = () =>
    vi.waitFor(() => expect(toast.error).toHaveBeenCalled(), {
      timeout: 4000,
    });

  it("keeps the warnings on a pull request's partial record", async () => {
    timeOutAfterWarnings();
    runRemote("/r-partial");
    await failed();
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
    expect(savedRecord()).toMatchObject({
      phase: "error",
      text: "Partial findings.",
      notices: [FIRST, SECOND],
    });
  });

  it("leaves the field off a partial record when the run sent none", async () => {
    h.notices = [];
    timeOutAfterWarnings();
    runRemote("/r-partial-quiet");
    await failed();
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
    expect(savedRecord()).toMatchObject({ phase: "error" });
    expect(savedRecord()).not.toHaveProperty("notices");
  });

  it("keeps the warnings on a commit review's partial result", async () => {
    timeOutAfterWarnings();
    triggerAutomations({
      kind: "commit",
      repoPath: "/r-commit-partial",
      hash: "abcdef1234567",
      title: "t",
      branch: "main",
    });
    await failed();
    await vi.waitFor(() => expect(addResult).toHaveBeenCalledTimes(1));
    expect(addResult.mock.calls[0]?.[0]).toMatchObject({
      phase: "error",
      notices: [FIRST, SECOND],
    });
  });
});

describe("an automated review that sent no warnings", () => {
  it("posts no warnings line, saves no warnings and announces success", async () => {
    h.notices = [];
    runRemote("/r-quiet");
    await settled();
    expect(remoteBody()).not.toContain(REVIEWER_WARNINGS_LEAD);
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
    expect(savedRecord()).not.toHaveProperty("notices");
    expect(toast.success).toHaveBeenCalledWith("AI review posted on #12");
    expect(toast.warning).not.toHaveBeenCalled();
    expect(osTitle("review-posted")).toBe("AI review posted on #12");
  });
});

describe("an automated agentic review whose head worktree can't be prepared", () => {
  it("fails, posts nothing and gives its claim back", async () => {
    h.ai = {
      provider: "claude-cli",
      model: "m",
      cliRepoAware: true,
    } as AiSettings;
    const real = h.realRunCliStream;
    if (!real) throw new Error("the real runCliStream was not captured");
    vi.mocked(runCliStream).mockImplementation(real as typeof runCliStream);
    vi.mocked(gitReviewWorktree).mockRejectedValue(new Error("no such commit"));
    runRemote("/r-no-head");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled(), {
      timeout: 4000,
    });
    expect(String(vi.mocked(toast.error).mock.calls[0]?.[0])).toContain(
      REVIEW_HEAD_UNAVAILABLE,
    );
    expect(runAgentReview).not.toHaveBeenCalled();
    expect(forgePrComment).not.toHaveBeenCalled();
    expect(saveReview).not.toHaveBeenCalled();
    expect(h.commands).toContain("release_automation_claim");
  });
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
  expect(h.strays).toEqual([]);
});
