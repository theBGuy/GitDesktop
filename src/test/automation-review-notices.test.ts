import { renderHook } from "@testing-library/react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CHANNEL_TERMINAL_WAIT_MS, runAgentReview } from "@/lib/ai/agent";
import { REVIEWER_WARNINGS_LEAD } from "@/lib/ai/comment-branding";
import { FORGE_DIFF_READ_LIMIT_BYTES } from "@/lib/ai/forge-diff-limit";
import { filterDiffByAiIgnore } from "@/lib/ai/ignore";
import {
  REVIEW_HEAD_UNAVAILABLE,
  REVIEW_HEAD_UNKNOWN,
  runCliStream,
} from "@/lib/ai/stream";
import type { AiSettings } from "@/lib/ai/types";
import { updateAutomationActivity } from "@/lib/automations/history";
import {
  type AutomationRunResult,
  useAutomationResults,
} from "@/lib/automations/results";
import {
  type AutomationEvent,
  runAutomationNow,
  triggerAutomations,
} from "@/lib/automations/runner";
import { loadAutomations } from "@/lib/automations/store";
import {
  forgePrComment,
  forgePrDiff,
  forgePrDiffAt,
  forgePrHeadProof,
  forgePrView,
  gitBranchDiff,
  gitBranches,
  gitBranchTips,
  gitCommitDiff,
  gitReviewWorktree,
} from "@/lib/git/api";
import type { ForgeStatus, PrDetails } from "@/lib/git/types";
import { emitNotification } from "@/lib/notifications/emit";
import type { LocalPr } from "@/lib/pulls/local";
import type { PersistedReview } from "@/lib/pulls/reviews-history";
import { listReviews, saveReview } from "@/lib/pulls/reviews-history";
import { queryClient } from "@/lib/query-client";
import { useConfirm } from "@/lib/stores/confirm";
import {
  cancelReview,
  REVIEW_DIFF_UNPROVEN,
  useReviewTasks,
} from "@/lib/stores/reviews";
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
  /** The arguments of each command, in the order of `commands`. */
  commandArgs: [] as (Record<string, unknown> | undefined)[],
  strays: [] as string[],
  /** Whether `git_review_worktree` is answered; otherwise a call is a stray. */
  answersWorktree: false,
  localBodies: [] as string[],
  realRunCliStream: null as null | ((...a: never[]) => Promise<void>),
  realRunAgentReview: null as null | ((...a: never[]) => Promise<unknown>),
  /** What the mocked `agent_review` command answers. */
  agentReviewReply: null as unknown,
  /** The text the ignore filter leaves; null keeps the diff whole. */
  filteredText: null as string | null,
  gitCommitDiff: vi.fn(),
  filterDiffByAiIgnore: vi.fn(),
  loadSettings: vi.fn(),
  aiExcludePatterns: vi.fn(),
}));

vi.mock("@/lib/ai/stream", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/ai/stream")>();
  h.realRunCliStream = real.runCliStream as never;
  return { ...real, runCliStream: vi.fn() };
});
vi.mock("@/lib/ai/agent", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/ai/agent")>();
  h.realRunAgentReview = real.runAgentReview as never;
  return { ...real, runAgentReview: vi.fn() };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: (message: unknown) => void = () => undefined;
  },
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
  forgePrView: vi.fn(),
  forgePrPoll: async () => [],
  forgePrDiff: vi.fn(
    async () => "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n",
  ),
  forgePrDiffAt: vi.fn(),
  forgePrHeadProof: vi.fn(),
  forgePrComment: vi.fn(async () => ({ failedAttachments: [] })),
  forgePrExternalReviews: async () => [],
  readRepoInstructions: async () => null,
  gitBranchTips: vi.fn(),
  gitBranches: vi.fn(),
  gitBranchDiff: vi.fn(async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: false,
    files: [{ path: "f", added: 1, deleted: 0, isBinary: false }],
    excludedFiles: 0,
    unreadableFiles: 0,
  })),
  gitCommitDiff: h.gitCommitDiff,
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
  loadSettings: h.loadSettings,
  effectiveReviewAi: () => h.ai,
}));
vi.mock("@/lib/automations/store", async (importOriginal) => {
  const config = {
    schemaVersion: 2,
    lifecycles: {
      "pr-open": { actions: { general: { enabled: true } } },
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
  recordAutomationActivity: vi.fn(async () => "entry"),
  updateAutomationActivity: vi.fn(async () => undefined),
}));
vi.mock("@/lib/stores/reviews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/reviews")>()),
  hasLiveAutomationRun: async () => false,
}));
// The runner calls the claim commands directly, so there is no api function to mock.
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    h.commands.push(cmd);
    h.commandArgs.push(args);
    switch (cmd) {
      case "claim_automation_run":
        return true;
      case "release_automation_claim":
      case "touch_automation_claim":
        return undefined;
      case "agent_review":
        return h.agentReviewReply;
      default:
        if (cmd === "git_review_worktree" && h.answersWorktree) return null;
        h.strays.push(cmd);
        throw new Error(`unexpected command ${cmd}`);
    }
  },
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: h.aiExcludePatterns,
  filterDiffByAiIgnore: h.filterDiffByAiIgnore,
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
  listReviews: vi.fn(async () => []),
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
  repoIdentityStrict: async (p: string) => p,
  repoIdentityUnmemoized: async (p: string) => p,
}));

/** The forge PR read every remote run makes, naming the PR head. */
const PR_HEAD = "abc1234567abc1234567abc1234567abc1234567";
const PR_VIEW = {
  state: "OPEN",
  title: "Fix",
  baseRefName: "main",
  headRefName: "feat",
  body: "",
  headSha: PR_HEAD,
  commits: [],
  commitsUnknown: false,
  files: [{ path: "f", additions: 1, deletions: 0 }],
  filesUnknown: false,
  filesTruncated: false,
} as unknown as PrDetails;

/** A one-file forge diff, and the same text padded to the forge's read limit
 *  so the cut lands inside that file's hunk. */
const ONE_FILE_DIFF =
  "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n";
const CUT_DIFF =
  ONE_FILE_DIFF +
  "x".repeat(FORGE_DIFF_READ_LIMIT_BYTES - ONE_FILE_DIFF.length);

/** The file-list lines a cut diff gets in place of the "authoritative" ones. */
const FILES_CUT_PARTIAL_LINE =
  "[file list may be incomplete, and the diff below was cut short — a changed file may appear in neither]";
const FILES_PARTIAL_LINE =
  "[file list may be incomplete — the diff is authoritative]";

/** `PR_VIEW` listing `paths` as its changed files, each with five added lines
 *  after `f`'s one. */
const viewListing = (...paths: string[]) =>
  ({
    ...PR_VIEW,
    files: [
      { path: "f", additions: 1, deletions: 0 },
      ...paths.map((path) => ({ path, additions: 5, deletions: 0 })),
    ],
  }) as PrDetails;

/** Every argument of the one model run, serialized, so a prompt line can be
 *  looked for whichever field carries it. */
const modelRunArgs = () =>
  JSON.stringify(vi.mocked(runCliStream).mock.calls[0]?.[0]);

/** The tail of the toast a review skipped for a replaced head shows. */
const HEAD_MOVED_TOAST =
  "skipped — the pull request's head commit changed before it ran.";

/** Waits until the history row's latest update records `code` for the general
 *  review. */
const historyRecords = (code: string) =>
  vi.waitFor(() =>
    expect(
      vi
        .mocked(updateAutomationActivity)
        .mock.calls.at(-1)?.[2]
        .find((o) => o.action === "general")?.code,
    ).toBe(code),
  );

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
  h.commandArgs = [];
  h.localBodies = [];
  h.filteredText = null;
  h.loadSettings.mockReset();
  h.loadSettings.mockImplementation(async () => ({
    hideAi: false,
    reviewAi: h.ai,
    aiIgnorePatterns: [],
    globalInstructions: "",
  }));
  h.aiExcludePatterns.mockReset();
  h.aiExcludePatterns.mockImplementation(async () => []);
  vi.mocked(gitCommitDiff).mockReset();
  vi.mocked(gitCommitDiff).mockImplementation(async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: false,
    files: [{ path: "f", added: 1, deleted: 0, isBinary: false }],
    excludedFiles: 0,
    unreadableFiles: 0,
  }));
  vi.mocked(filterDiffByAiIgnore).mockReset();
  vi.mocked(filterDiffByAiIgnore).mockImplementation(async (a) => ({
    text: h.filteredText ?? a.text,
    files: a.files,
    excludedFiles: 0,
    unreadableFiles: 0,
    unkeyableSections: 0,
  }));
  vi.mocked(runCliStream).mockReset();
  vi.mocked(runCliStream).mockImplementation(async (args) => {
    for (const n of h.notices) args.onNotice?.(n);
    args.setText("Looks good.");
  });
  vi.mocked(runAgentReview).mockReset();
  vi.mocked(gitReviewWorktree).mockReset();
  vi.mocked(forgePrView).mockReset();
  vi.mocked(forgePrView).mockImplementation(async () => PR_VIEW);
  vi.mocked(forgePrDiffAt).mockReset();
  vi.mocked(forgePrDiffAt).mockResolvedValue({
    diff: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n",
    headProof: "proven",
  });
  vi.mocked(forgePrHeadProof).mockReset();
  vi.mocked(forgePrHeadProof).mockResolvedValue("proven");
  vi.mocked(gitBranchTips).mockReset();
  vi.mocked(gitBranchTips).mockImplementation(
    async (_repo, heads): Promise<Record<string, string>> =>
      heads.includes("lp-head") ? { "lp-head": LOCAL_HEAD } : {},
  );
  vi.mocked(gitBranches).mockReset();
  vi.mocked(gitBranches).mockImplementation(async () => []);
  vi.mocked(updateAutomationActivity).mockClear();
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

  it("keys a commit's failure row by the partial it opens, so two can't share one", async () => {
    timeOutAfterWarnings();
    const failures = () =>
      vi
        .mocked(emitNotification)
        .mock.calls.map(([n]) => n.row)
        .filter((r) => r.kind === "review-failed");
    for (const count of [1, 2]) {
      triggerAutomations({
        kind: "commit",
        repoPath: "/r-commit-twice",
        hash: "abcdef1234567",
        title: "t",
        branch: "main",
      });
      await vi.waitFor(() => expect(failures()).toHaveLength(count), {
        timeout: 4000,
      });
    }
    const [first, second] = failures();
    expect(first.dedupeKey).not.toBe(second.dedupeKey);
    for (const r of [first, second])
      expect(r.dedupeKey).toContain(
        r.target?.type === "automation-result" ? r.target.id : "no result",
      );
  });

  it("keys a pull request's failure row by no partial: its panel holds that", async () => {
    timeOutAfterWarnings();
    runRemote("/r-partial-key");
    await failed();
    await vi.waitFor(() =>
      expect(postedRow("review-failed")?.dedupeKey).toMatch(
        /^automation-failed:.r-partial-key:pr-[a-z]+:[0-9]+:general$/,
      ),
    );
  });
});

describe("an automated review of a forge diff that may be cut at the read limit", () => {
  const SHORT_DIFF =
    "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n";

  it.each([
    ["at the read limit", "/r-cut-at-limit", FORGE_DIFF_READ_LIMIT_BYTES, true],
    [
      "one byte under where a cut ends",
      "/r-cut-under",
      FORGE_DIFF_READ_LIMIT_BYTES - 4,
      false,
    ],
  ] as const)(
    "tells the reviewer whether coverage is partial for a forge text %s, though filtering shortened it",
    async (_, repo, bytes, cut) => {
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: SHORT_DIFF + "x".repeat(bytes - SHORT_DIFF.length),
        headProof: "proven",
      });
      h.filteredText = SHORT_DIFF;
      runRemote(repo);
      await settled();
      const args = JSON.stringify(vi.mocked(runCliStream).mock.calls[0]?.[0]);
      // The filtered text reached the prompt, so the budget cut nothing.
      expect(args).not.toContain("x".repeat(100));
      if (cut) {
        expect(args).toContain("[diff truncated");
        expect(args).toContain(
          "Review what is shown and note that coverage is partial.",
        );
      } else expect(args).not.toContain("[diff truncated");
    },
  );

  it("lists a file whose section lies past the cut from the pull request read", async () => {
    vi.mocked(forgePrView).mockImplementation(async () =>
      viewListing("src/payment.ts"),
    );
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: CUT_DIFF,
      headProof: "proven",
    });
    h.filteredText = SHORT_DIFF;
    runRemote("/r-past-cut");
    await settled();
    const args = modelRunArgs();
    expect(args).toContain("src/payment.ts +5 -0");
    expect(args).not.toContain("diff --git a/src/payment.ts");
    expect(args).not.toContain("[file list");
    // The ignore filter sees the listed name, so a hidden one is dropped.
    expect(
      vi
        .mocked(filterDiffByAiIgnore)
        .mock.calls[0]?.[0].files.map((f) => f.path),
    ).toContain("src/payment.ts");
  });

  it("says a partial list past the cut appears in neither list nor diff", async () => {
    vi.mocked(forgePrView).mockImplementation(async () => ({
      ...viewListing("src/payment.ts"),
      filesUnknown: true,
    }));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: CUT_DIFF,
      headProof: "proven",
    });
    h.filteredText = SHORT_DIFF;
    runRemote("/r-past-cut-partial");
    await settled();
    const args = modelRunArgs();
    expect(args).toContain(FILES_CUT_PARTIAL_LINE);
    expect(args).not.toContain("the diff is authoritative");
  });

  it("leaves out a listed file the ignore rules hide", async () => {
    vi.mocked(forgePrView).mockImplementation(async () =>
      viewListing("src/payment.ts"),
    );
    vi.mocked(filterDiffByAiIgnore).mockImplementation(async (a) => ({
      text: a.text,
      files: a.files.filter((f) => f.path !== "src/payment.ts"),
      excludedFiles: 1,
      unreadableFiles: 0,
      unkeyableSections: 0,
    }));
    runRemote("/r-list-hidden");
    await settled();
    const args = modelRunArgs();
    expect(args).toContain("f +1 -0");
    expect(args).not.toContain("src/payment.ts");
  });

  it("lists the text's sections a partial list lacks, a binary one included", async () => {
    const extra =
      "diff --git a/src/extra.ts b/src/extra.ts\n--- a/src/extra.ts\n+++ b/src/extra.ts\n@@ -1 +1,2 @@\n-a\n+b\n+c\n";
    const binary =
      "diff --git a/img/logo.png b/img/logo.png\nindex 1111111..2222222 100644\nBinary files a/img/logo.png and b/img/logo.png differ\n";
    vi.mocked(forgePrView).mockImplementation(async () => ({
      ...viewListing("src/listed.ts"),
      filesUnknown: true,
    }));
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: ONE_FILE_DIFF + extra + binary,
      headProof: "proven",
    });
    runRemote("/r-list-partial-unlisted");
    await settled();
    expect(modelRunArgs()).toContain(
      `f +1 -0\\nsrc/listed.ts +5 -0\\nsrc/extra.ts +2 -1\\nimg/logo.png (binary)\\n${FILES_PARTIAL_LINE}`,
    );
  });

  it("calls an uncut diff authoritative over a partial list", async () => {
    vi.mocked(forgePrView).mockImplementation(async () => ({
      ...PR_VIEW,
      filesUnknown: true,
    }));
    runRemote("/r-uncut-partial");
    await settled();
    expect(modelRunArgs()).toContain(FILES_PARTIAL_LINE);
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

describe("an automated review that reads the repository", () => {
  const done = {
    kind: "done",
    text: "Looks good.",
    isError: false,
    costUsd: null,
  } as const;

  beforeEach(() => {
    h.ai = {
      provider: "codex-cli",
      model: "m",
      cliRepoAware: false,
    } as AiSettings;
    h.notices = [];
    const real = h.realRunCliStream;
    if (!real) throw new Error("the real runCliStream was not captured");
    vi.mocked(runCliStream).mockImplementation(real as typeof runCliStream);
    vi.mocked(runAgentReview).mockImplementation(async (args) => {
      args.onEvent(done);
      return done;
    });
    vi.mocked(gitReviewWorktree).mockResolvedValue({
      path: "/wt",
      leftOut: [],
    });
  });

  /** A pr-open event that carries no head, as a create dialog sends one whose
   *  comparison was unavailable. */
  function openEvent(
    repoPath: string,
    target: Extract<AutomationEvent, { kind: "pr-open" }>["target"],
  ): AutomationEvent {
    queryClient.setQueryData(["repo", repoPath, "forge-status"], {
      provider: "github",
    } as ForgeStatus);
    return {
      kind: "pr-open",
      repoPath,
      base: "main",
      head: target.type === "local" ? "lp-head" : "feat",
      title: "Fix",
      body: "",
      commitSubjects: [],
      target,
    };
  }

  /** Waits until the run toasted its failure, and returns the toast's text. */
  async function failure() {
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled(), {
      timeout: 4000,
    });
    return String(vi.mocked(toast.error).mock.calls[0]?.[0]);
  }

  it("an automated Codex review with repository access off fails when the worktree can't be prepared, posts nothing and saves nothing", async () => {
    vi.mocked(gitReviewWorktree).mockRejectedValue(new Error("no such commit"));
    runRemote("/r-codex-no-worktree");
    expect(await failure()).toContain(REVIEW_HEAD_UNAVAILABLE);
    expect(runAgentReview).not.toHaveBeenCalled();
    expect(forgePrComment).not.toHaveBeenCalled();
    expect(saveReview).not.toHaveBeenCalled();
    expect(h.commands).toContain("release_automation_claim");
  });

  it("an automated review of a remote pull request with no head reads it from the forge", async () => {
    triggerAutomations(
      openEvent("/r-open-forge", { type: "remote", number: 12 }),
    );
    await settled();
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r-open-forge", PR_HEAD, {
      kind: "codex",
      binPath: null,
    });
    remoteBody();
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
    expect(savedRecord().headSha).toBe(PR_HEAD);
  });

  it("an automated review of a remote pull request with no head whose read fails reads its diff by number", async () => {
    // A diff-only run, so a headless read may go on unpinned.
    h.ai = {
      provider: "claude-cli",
      model: "m",
      cliRepoAware: false,
    } as AiSettings;
    vi.mocked(runCliStream).mockImplementation(async (args) => {
      args.setText("Looks good.");
    });
    vi.mocked(forgePrDiff).mockClear();
    vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
    triggerAutomations(
      openEvent("/r-open-unread", { type: "remote", number: 12 }),
    );
    await settled();
    expect(forgePrDiff).toHaveBeenCalledWith("/r-open-unread", 12, "origin");
    expect(forgePrDiffAt).not.toHaveBeenCalled();
    remoteBody();
  });

  // A file<->symlink typechange in each direction, as git splits it.
  const LINK_TO_BINARY =
    "diff --git a/x b/x\ndeleted file mode 120000\nindex 3333ccc..0000000\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-target\n" +
    "diff --git a/x b/x\nnew file mode 100644\nindex 0000000..4444ddd\nBinary files /dev/null and b/x differ\n";
  const BINARY_TO_LINK =
    "diff --git a/x b/x\ndeleted file mode 100644\nindex 5555eee..0000000\nBinary files a/x and /dev/null differ\n" +
    "diff --git a/x b/x\nnew file mode 120000\nindex 0000000..6666fff\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+target\n";

  it.each([
    ["symlink to binary", "/r-open-unread-l2b", LINK_TO_BINARY, 0, 1],
    ["binary to symlink", "/r-open-unread-b2l", BINARY_TO_LINK, 1, 0],
  ] as const)(
    "an automated review of a remote pull request with no head whose read fails lists a %s typechange once",
    async (_, repo, typechange, added, deleted) => {
      h.ai = {
        provider: "claude-cli",
        model: "m",
        cliRepoAware: false,
      } as AiSettings;
      vi.mocked(runCliStream).mockImplementation(async (args) => {
        args.setText("Looks good.");
      });
      const binary =
        "diff --git a/img.png b/img.png\nindex 1111111..2222222 100644\nBinary files a/img.png and b/img.png differ\n";
      vi.mocked(forgePrDiff).mockClear();
      vi.mocked(forgePrDiff).mockResolvedValueOnce(
        typechange + ONE_FILE_DIFF + binary,
      );
      vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
      triggerAutomations(openEvent(repo, { type: "remote", number: 12 }));
      await settled();
      expect(forgePrDiff).toHaveBeenCalledTimes(1);
      expect(vi.mocked(filterDiffByAiIgnore).mock.calls[0]?.[0].files).toEqual([
        { path: "x", added, deleted, isBinary: false },
        { path: "f", added: 1, deleted: 0, isBinary: false },
        { path: "img.png", added: 0, deleted: 0, isBinary: true },
      ]);
    },
  );

  it("an automated review of a remote pull request whose event names its head records that head", async () => {
    const eventHead = PR_HEAD;
    triggerAutomations({
      ...openEvent("/r-open-event-head", { type: "remote", number: 12 }),
      headSha: eventHead,
    } as AutomationEvent);
    await settled();
    expect(gitReviewWorktree).toHaveBeenCalledWith(
      "/r-open-event-head",
      eventHead,
      { kind: "codex", binPath: null },
    );
    remoteBody();
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
    expect(savedRecord().headSha).toBe(eventHead);
  });

  it("a timed-out review of a remote pull request with no head keeps the head it read on its partial record", async () => {
    vi.mocked(runCliStream).mockImplementation(async (args) => {
      args.setText("Partial findings.");
      args.onTimedOut?.();
      throw new Error("The review timed out.");
    });
    triggerAutomations(
      openEvent("/r-open-partial", { type: "remote", number: 12 }),
    );
    await failure();
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
    expect(savedRecord()).toMatchObject({ phase: "error", headSha: PR_HEAD });
  });

  it("a re-run of a stored event with no head resolves it again", async () => {
    const event = openEvent("/r-open-rerun", { type: "remote", number: 12 });
    const before = structuredClone(event);
    vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
    triggerAutomations(event);
    expect(await failure()).toContain(REVIEW_HEAD_UNKNOWN);
    expect(event).toEqual(before);

    vi.mocked(toast.error).mockClear();
    vi.mocked(forgePrView).mockImplementation(async () => PR_VIEW);
    triggerAutomations(event);
    await settled();
    expect(gitReviewWorktree).toHaveBeenCalledWith("/r-open-rerun", PR_HEAD, {
      kind: "codex",
      binPath: null,
    });
    remoteBody();
    expect(event).toEqual(before);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("offline"))],
    [
      "names no head",
      () => Promise.resolve({ ...PR_VIEW, headSha: null, commits: [] }),
    ],
  ])(
    "an automated review of a remote pull request whose head the forge can't name fails, posts nothing and saves no completed record (the read %s)",
    async (_, answer) => {
      vi.mocked(forgePrView).mockImplementation(answer as typeof forgePrView);
      triggerAutomations(
        openEvent("/r-open-no-head", { type: "remote", number: 12 }),
      );
      expect(await failure()).toContain(REVIEW_HEAD_UNKNOWN);
      expect(runAgentReview).not.toHaveBeenCalled();
      expect(forgePrComment).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
      expect(emitNotification).toHaveBeenCalled();
      expect(posted("review-posted")).toBeUndefined();
    },
  );

  /** Runs `fn` with the security audit enabled beside the general review. */
  async function withSecurity(fn: () => Promise<void>) {
    const config = (await loadAutomations()) as unknown as {
      lifecycles: Record<string, { actions: Record<string, unknown> }>;
    };
    const actions = config.lifecycles["pr-open"].actions;
    actions.security = { enabled: true };
    try {
      await fn();
    } finally {
      delete actions.security;
    }
  }

  const HEAD_ONE = "1111111111111111111111111111111111111111";
  const HEAD_TWO = "2222222222222222222222222222222222222222";

  it("a two-action pass over a remote pull request event naming no head reads one snapshot, and both records name its head", async () => {
    await withSecurity(async () => {
      vi.mocked(forgePrView)
        .mockResolvedValueOnce({ ...PR_VIEW, headSha: HEAD_ONE })
        .mockResolvedValue({ ...PR_VIEW, headSha: HEAD_TWO });
      triggerAutomations(
        openEvent("/r-open-two-actions", { type: "remote", number: 12 }),
      );
      await vi.waitFor(() => expect(saveReview).toHaveBeenCalledTimes(2), {
        timeout: 4000,
      });
    });
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(saveReview).mock.calls.map(([, record]) => record.headSha),
    ).toEqual([HEAD_ONE, HEAD_ONE]);
  });

  it("a two-action pass over an event whose head the forge has since replaced skips both actions and posts nothing", async () => {
    await withSecurity(async () => {
      vi.mocked(forgePrView)
        .mockResolvedValueOnce({ ...PR_VIEW, headSha: HEAD_ONE })
        .mockResolvedValue({ ...PR_VIEW, headSha: HEAD_TWO });
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: "",
        headProof: "moved",
      });
      triggerAutomations({
        ...openEvent("/r-open-moved", { type: "remote", number: 12 }),
        headSha: HEAD_ONE,
      } as AutomationEvent);
      await vi.waitFor(() => expect(toast.info).toHaveBeenCalledTimes(2), {
        timeout: 4000,
      });
    });
    for (const [message] of vi.mocked(toast.info).mock.calls)
      expect(String(message)).toContain(HEAD_MOVED_TOAST);
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(forgePrComment).not.toHaveBeenCalled();
    expect(saveReview).not.toHaveBeenCalled();
    expect(posted("review-failed")).toBeUndefined();
    expect(
      h.commands.filter((c) => c === "release_automation_claim"),
    ).toHaveLength(2);
  });

  it("a remote pr-open whose fresh-looking local branch names a head the forge has replaced is skipped, reading no local diff", async () => {
    vi.mocked(gitBranchDiff).mockClear();
    vi.mocked(forgePrDiff).mockClear();
    vi.mocked(gitBranchTips).mockResolvedValue({ feat: PR_HEAD });
    vi.mocked(gitBranches).mockResolvedValue([
      {
        name: "main",
        isCurrent: false,
        upstream: "origin/main",
        lastCommitDate: "2026-09-01T00:00:00Z",
        archived: false,
        upstreamAhead: 0,
        upstreamBehind: 0,
        upstreamGone: false,
        upstreamRemote: "origin",
      },
    ] as unknown as Awaited<ReturnType<typeof gitBranches>>);
    vi.mocked(forgePrView).mockResolvedValue({
      ...PR_VIEW,
      headSha: HEAD_TWO,
    });
    triggerAutomations({
      ...openEvent("/r-open-stale-local", { type: "remote", number: 12 }),
      headSha: PR_HEAD,
    } as AutomationEvent);
    await vi.waitFor(() => expect(toast.info).toHaveBeenCalled(), {
      timeout: 4000,
    });
    expect(String(vi.mocked(toast.info).mock.calls[0]?.[0])).toContain(
      HEAD_MOVED_TOAST,
    );
    await historyRecords("head-moved");
    expect(gitBranchDiff).not.toHaveBeenCalled();
    expect(forgePrView).toHaveBeenCalledTimes(2);
    expect(forgePrDiffAt).not.toHaveBeenCalled();
    expect(forgePrDiff).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(runAgentReview).not.toHaveBeenCalled();
    expect(forgePrComment).not.toHaveBeenCalled();
    expect(saveReview).not.toHaveBeenCalled();
    expect(h.commands).toContain("release_automation_claim");
  });

  it("a remote pull request event naming no head keeps its full head when the moved re-read names only an abbreviated one", async () => {
    vi.mocked(forgePrView)
      .mockResolvedValueOnce(PR_VIEW)
      .mockResolvedValue({
        ...PR_VIEW,
        headSha: HEAD_TWO.slice(0, 12),
        commits: [],
      });
    vi.mocked(forgePrDiffAt)
      .mockResolvedValueOnce({ diff: "", headProof: "moved" })
      .mockResolvedValue({
        diff: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n",
        headProof: "proven",
      });
    triggerAutomations(
      openEvent("/r-open-moved-short", { type: "remote", number: 12 }),
    );
    await settled();
    expect(
      vi.mocked(forgePrDiffAt).mock.calls.map(([, , , pin]) => pin.head),
    ).toEqual([PR_HEAD, PR_HEAD]);
    await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
    expect(savedRecord().headSha).toBe(PR_HEAD);
  });

  describe("the files list it reviews", () => {
    beforeEach(() => {
      // A diff-only run, whose prompt the stub captures.
      h.ai = {
        provider: "claude-cli",
        model: "m",
        cliRepoAware: false,
      } as AiSettings;
      vi.mocked(runCliStream).mockImplementation(async (args) => {
        args.setText("Looks good.");
      });
    });

    it("comes from the re-read that answered after a move", async () => {
      vi.mocked(forgePrView)
        .mockResolvedValueOnce(viewListing("src/first.ts"))
        .mockResolvedValue(viewListing("src/fresh.ts"));
      vi.mocked(forgePrDiffAt).mockResolvedValueOnce({
        diff: "",
        headProof: "moved",
      });
      triggerAutomations(
        openEvent("/r-list-moved", { type: "remote", number: 12 }),
      );
      await settled();
      const args = modelRunArgs();
      expect(args).toContain("src/fresh.ts +5 -0");
      expect(args).not.toContain("src/first.ts");
      expect(args).not.toContain("[file list");
    });

    it("keeps the first read's list when the re-read after a move fails", async () => {
      vi.mocked(forgePrView)
        .mockResolvedValueOnce(viewListing("src/first.ts"))
        .mockRejectedValueOnce(new Error("offline"));
      vi.mocked(forgePrDiffAt).mockResolvedValueOnce({
        diff: "",
        headProof: "moved",
      });
      triggerAutomations(
        openEvent("/r-list-moved-unread", { type: "remote", number: 12 }),
      );
      await settled();
      expect(modelRunArgs()).toContain("src/first.ts +5 -0");
    });

    it("keeps the first read's list, as partial, when the re-read after a move names another head and base", async () => {
      const baseA = "a".repeat(40);
      const baseB = "b".repeat(40);
      vi.mocked(forgePrView)
        .mockResolvedValueOnce({
          ...viewListing("src/first.ts"),
          baseSha: baseA,
        })
        .mockResolvedValue({
          ...viewListing("src/fresh.ts"),
          headSha: HEAD_TWO.slice(0, 12),
          baseSha: baseB,
        });
      vi.mocked(forgePrDiffAt)
        .mockResolvedValueOnce({ diff: "", headProof: "moved" })
        .mockResolvedValueOnce({
          diff: `${ONE_FILE_DIFF}diff --git a/src/extra.ts b/src/extra.ts\n--- a/src/extra.ts\n+++ b/src/extra.ts\n@@ -1 +1,2 @@\n-a\n+b\n+c\n`,
          headProof: "proven",
        });
      triggerAutomations(
        openEvent("/r-list-other-head", { type: "remote", number: 12 }),
      );
      await settled();
      expect(
        vi.mocked(forgePrDiffAt).mock.calls.map(([, , , pin]) => pin.baseSha),
      ).toEqual([baseA, baseB]);
      const args = modelRunArgs();
      // The re-read's base was diffed against, so the first read's list can't
      // vouch for it: the text's other sections join it, and it says so.
      expect(args).toContain(
        `f +1 -0\\nsrc/first.ts +5 -0\\nsrc/extra.ts +2 -1\\n${FILES_PARTIAL_LINE}`,
      );
      expect(args).not.toContain("src/fresh.ts");
    });

    it("takes a pull request read that named no full head beside a text read by number, as partial", async () => {
      vi.mocked(forgePrView).mockResolvedValue({
        ...viewListing("src/listed.ts"),
        headSha: null,
        commits: [],
      });
      triggerAutomations(
        openEvent("/r-list-unpinned-answered", {
          type: "remote",
          number: 12,
        }),
      );
      await settled();
      const args = modelRunArgs();
      expect(args).toContain(
        `f +1 -0\\nsrc/listed.ts +5 -0\\n${FILES_PARTIAL_LINE}`,
      );
    });

    it("read off a cut diff by number says it may be incomplete", async () => {
      vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
      vi.mocked(forgePrDiff).mockResolvedValueOnce(CUT_DIFF);
      h.filteredText = ONE_FILE_DIFF;
      triggerAutomations(
        openEvent("/r-list-unpinned-cut", { type: "remote", number: 12 }),
      );
      await settled();
      const args = modelRunArgs();
      expect(args).toContain(`f +1 -0\\n${FILES_CUT_PARTIAL_LINE}`);
      expect(args).not.toContain("the diff is authoritative");
    });

    it("read off an uncut diff by number carries no disclosure", async () => {
      vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
      triggerAutomations(
        openEvent("/r-list-unpinned", { type: "remote", number: 12 }),
      );
      await settled();
      const args = modelRunArgs();
      expect(args).toContain("f +1 -0");
      expect(args).not.toContain("[file list");
    });
  });

  describe("on a pr-sync event", () => {
    /** A pr-sync event as a Bitbucket poll fires it: the head as the forge
     *  abbreviates it, and no full head to fetch. */
    function syncEvent(repoPath: string, headSha: string, base = "main") {
      return {
        ...openEvent(repoPath, { type: "remote", number: 12 }),
        kind: "pr-sync",
        base,
        headSha,
      } as AutomationEvent;
    }
    const SHORT_HEAD = PR_HEAD.slice(0, 12);

    // pr-sync re-reviews only a pull request this mode already reviewed.
    beforeEach(() => {
      vi.mocked(listReviews).mockImplementation(async () => [
        { mode: "general", headSha: HEAD_ONE } as PersistedReview,
      ]);
    });
    afterEach(() => {
      vi.mocked(listReviews).mockImplementation(async () => []);
    });

    it("a pr-sync naming an abbreviated head pins the full head the forge names, and records the event's head", async () => {
      vi.mocked(forgePrDiff).mockClear();
      triggerAutomations(syncEvent("/r-sync-short", SHORT_HEAD));
      await settled();
      expect(forgePrDiffAt).toHaveBeenCalledWith(
        "/r-sync-short",
        12,
        "origin",
        expect.objectContaining({ head: PR_HEAD, baseRef: "main" }),
      );
      expect(forgePrDiff).not.toHaveBeenCalled();
      expect(gitReviewWorktree).toHaveBeenCalledWith("/r-sync-short", PR_HEAD, {
        kind: "codex",
        binPath: null,
      });
      remoteBody();
      await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
      expect(savedRecord().headSha).toBe(SHORT_HEAD);
    });

    it("a pr-sync naming an abbreviated head pins the full head once a lagging read agrees", async () => {
      vi.mocked(forgePrView)
        .mockResolvedValueOnce({ ...PR_VIEW, headSha: HEAD_TWO })
        .mockImplementation(async () => PR_VIEW);
      triggerAutomations(syncEvent("/r-sync-lagging", SHORT_HEAD));
      await settled();
      expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
      expect(forgePrDiffAt).toHaveBeenCalledWith(
        "/r-sync-lagging",
        12,
        "origin",
        expect.objectContaining({ head: PR_HEAD }),
      );
      expect(gitReviewWorktree).toHaveBeenCalledWith(
        "/r-sync-lagging",
        PR_HEAD,
        { kind: "codex", binPath: null },
      );
    });

    it("a pr-sync naming an abbreviated head is skipped when the forge still names another head after the wait", async () => {
      vi.mocked(forgePrView).mockResolvedValue({
        ...PR_VIEW,
        headSha: HEAD_TWO,
      });
      triggerAutomations(syncEvent("/r-sync-moved", SHORT_HEAD));
      await vi.waitFor(() => expect(toast.info).toHaveBeenCalled(), {
        timeout: 4000,
      });
      expect(String(vi.mocked(toast.info).mock.calls[0]?.[0])).toContain(
        HEAD_MOVED_TOAST,
      );
      expect(forgePrView).toHaveBeenCalledTimes(2);
      expect(forgePrDiffAt).not.toHaveBeenCalled();
      expect(forgePrComment).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
    });

    it.each([
      ["names the same head abbreviated", "/r-sync-short-only", [SHORT_HEAD]],
      [
        "names another head and its re-read agrees abbreviated",
        "/r-sync-short-again",
        [HEAD_TWO, SHORT_HEAD],
      ],
    ])(
      "a pr-sync naming an abbreviated head whose pull request read %s stops as unproven and reads no diff",
      async (_, repo, heads) => {
        vi.mocked(forgePrDiff).mockClear();
        for (const head of heads)
          vi.mocked(forgePrView).mockResolvedValueOnce({
            ...PR_VIEW,
            headSha: head,
            commits: [],
          });
        triggerAutomations(syncEvent(repo, SHORT_HEAD));
        expect(await failure()).toContain(REVIEW_DIFF_UNPROVEN);
        await historyRecords("failed");
        expect(forgePrView).toHaveBeenCalledTimes(heads.length);
        expect(forgePrDiff).not.toHaveBeenCalled();
        expect(forgePrDiffAt).not.toHaveBeenCalled();
        expect(runAgentReview).not.toHaveBeenCalled();
        expect(forgePrComment).not.toHaveBeenCalled();
        expect(saveReview).not.toHaveBeenCalled();
        expect(h.commands).toContain("release_automation_claim");
      },
    );

    it("a pr-sync naming a full head whose pull request reads both fail stops with the read's error", async () => {
      vi.mocked(forgePrDiff).mockClear();
      vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
      triggerAutomations(syncEvent("/r-sync-unread", PR_HEAD));
      expect(await failure()).toContain("offline");
      expect(forgePrView).toHaveBeenCalledTimes(2);
      expect(forgePrDiffAt).not.toHaveBeenCalled();
      expect(forgePrDiff).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
    });

    /** Expects the run skipped for a replaced head, before reading any diff. */
    async function skippedAsMoved() {
      await vi.waitFor(() => expect(toast.info).toHaveBeenCalled(), {
        timeout: 4000,
      });
      expect(String(vi.mocked(toast.info).mock.calls[0]?.[0])).toContain(
        HEAD_MOVED_TOAST,
      );
      await historyRecords("head-moved");
      expect(toast.error).not.toHaveBeenCalled();
      expect(runAgentReview).not.toHaveBeenCalled();
      expect(forgePrDiffAt).not.toHaveBeenCalled();
      expect(forgePrDiff).not.toHaveBeenCalled();
      expect(forgePrComment).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
      expect(h.commands).toContain("release_automation_claim");
    }

    it("a pr-sync naming a full head the forge has replaced on both reads is skipped", async () => {
      vi.mocked(forgePrDiff).mockClear();
      vi.mocked(forgePrView).mockResolvedValue({
        ...PR_VIEW,
        headSha: HEAD_TWO,
      });
      triggerAutomations(syncEvent("/r-sync-full-moved", PR_HEAD));
      await skippedAsMoved();
      expect(forgePrView).toHaveBeenCalledTimes(2);
    });

    it("a pr-sync naming a full head runs at it once a lagging read agrees", async () => {
      vi.mocked(forgePrView)
        .mockResolvedValueOnce({ ...PR_VIEW, headSha: HEAD_TWO })
        .mockImplementation(async () => PR_VIEW);
      triggerAutomations(syncEvent("/r-sync-full-lagging", PR_HEAD));
      await settled();
      expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
      expect(forgePrDiffAt).toHaveBeenCalledWith(
        "/r-sync-full-lagging",
        12,
        "origin",
        expect.objectContaining({ head: PR_HEAD }),
      );
      await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
      expect(savedRecord().headSha).toBe(PR_HEAD);
    });

    it("a pr-sync whose head check re-read fails stops with that read's error, never as a replaced head", async () => {
      vi.mocked(forgePrDiff).mockClear();
      vi.mocked(forgePrView)
        .mockResolvedValueOnce({ ...PR_VIEW, headSha: HEAD_TWO })
        .mockRejectedValue(new Error("forge offline"));
      triggerAutomations(syncEvent("/r-sync-recheck-fails", PR_HEAD));
      expect(await failure()).toContain("forge offline");
      await historyRecords("failed");
      expect(toast.info).not.toHaveBeenCalled();
      expect(forgePrDiffAt).not.toHaveBeenCalled();
      expect(forgePrDiff).not.toHaveBeenCalled();
      expect(forgePrComment).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
      expect(h.commands).toContain("release_automation_claim");
    });

    it("a pr-sync whose head check re-read names no head stops without a head to review", async () => {
      vi.mocked(forgePrDiff).mockClear();
      vi.mocked(forgePrView)
        .mockResolvedValueOnce({ ...PR_VIEW, headSha: HEAD_TWO })
        .mockResolvedValue({ ...PR_VIEW, headSha: null, commits: [] });
      triggerAutomations(syncEvent("/r-sync-recheck-headless", PR_HEAD));
      expect(await failure()).toContain(REVIEW_HEAD_UNKNOWN);
      expect(toast.info).not.toHaveBeenCalled();
      expect(forgePrDiffAt).not.toHaveBeenCalled();
      expect(forgePrDiff).not.toHaveBeenCalled();
    });

    it("a pr-sync whose pinned diff no read proves twice fails and posts nothing", async () => {
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: "diff --git a/f b/f\n+x\n",
        headProof: "unproven",
      });
      vi.mocked(forgePrHeadProof).mockRejectedValue(new Error("offline"));
      triggerAutomations(syncEvent("/r-sync-unproven", PR_HEAD));
      expect(await failure()).toContain(REVIEW_DIFF_UNPROVEN);
      await historyRecords("failed");
      expect(forgePrDiffAt).toHaveBeenCalledTimes(2);
      expect(runAgentReview).not.toHaveBeenCalled();
      expect(forgePrComment).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
      expect(h.commands).toContain("release_automation_claim");
    });

    it("a pr-sync whose pull request moves is skipped when the re-read names another abbreviated head", async () => {
      vi.mocked(forgePrView)
        .mockResolvedValueOnce(PR_VIEW)
        .mockResolvedValue({
          ...PR_VIEW,
          headSha: HEAD_TWO.slice(0, 12),
          commits: [],
        });
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: "",
        headProof: "moved",
      });
      triggerAutomations(syncEvent("/r-sync-moved-short", PR_HEAD));
      await vi.waitFor(() => expect(toast.info).toHaveBeenCalled(), {
        timeout: 4000,
      });
      expect(String(vi.mocked(toast.info).mock.calls[0]?.[0])).toContain(
        HEAD_MOVED_TOAST,
      );
      expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
      expect(runAgentReview).not.toHaveBeenCalled();
      expect(forgePrComment).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
      expect(h.commands).toContain("release_automation_claim");
    });

    it("a pr-sync naming its full head in capitals pins and checks out the lowercase head", async () => {
      triggerAutomations(syncEvent("/r-sync-upper", PR_HEAD.toUpperCase()));
      await settled();
      expect(forgePrDiffAt).toHaveBeenCalledWith(
        "/r-sync-upper",
        12,
        "origin",
        expect.objectContaining({ head: PR_HEAD }),
      );
      expect(gitReviewWorktree).toHaveBeenCalledWith("/r-sync-upper", PR_HEAD, {
        kind: "codex",
        binPath: null,
      });
    });

    it("a pr-sync cancelled during its head check's wait reads nothing more", async () => {
      vi.mocked(forgePrView).mockResolvedValue({
        ...PR_VIEW,
        headSha: HEAD_TWO,
      });
      triggerAutomations(syncEvent("/r-sync-cancel", PR_HEAD));
      await vi.waitFor(() => expect(forgePrView).toHaveBeenCalledTimes(1));
      const tasks = renderHook(() => useReviewTasks()).result.current;
      const key = tasks.find((t) => t.key.startsWith("auto:"))?.key;
      if (!key) throw new Error("the automated run has no task row");
      cancelReview(key);
      await vi.waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          "AI review cancelled.",
          expect.anything(),
        ),
      );
      await historyRecords("cancelled");
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(forgePrView).toHaveBeenCalledTimes(1);
      expect(forgePrDiffAt).not.toHaveBeenCalled();
      expect(runAgentReview).not.toHaveBeenCalled();
      expect(String(vi.mocked(toast.info).mock.calls)).not.toContain(
        HEAD_MOVED_TOAST,
      );
    });

    it("a pr-sync stopped while its pull request read is held settles as cancelled and reads nothing more", async () => {
      let answer: (pr: PrDetails) => void = () => undefined;
      vi.mocked(forgePrView).mockImplementationOnce(
        () =>
          new Promise<PrDetails>((resolve) => {
            answer = resolve;
          }),
      );
      triggerAutomations(syncEvent("/r-sync-held-stop", PR_HEAD));
      await vi.waitFor(() => expect(forgePrView).toHaveBeenCalledTimes(1));
      const tasks = renderHook(() => useReviewTasks()).result.current;
      const key = tasks.find((t) => t.key.startsWith("auto:"))?.key;
      if (!key) throw new Error("the automated run has no task row");
      cancelReview(key);
      await vi.waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          "AI review cancelled.",
          expect.anything(),
        ),
      );
      await historyRecords("cancelled");
      // The held read's late answer starts nothing.
      answer(PR_VIEW);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(forgePrView).toHaveBeenCalledTimes(1);
      expect(forgePrDiffAt).not.toHaveBeenCalled();
      expect(forgePrDiff).not.toHaveBeenCalled();
      expect(runAgentReview).not.toHaveBeenCalled();
    });

    it.each([
      ["a full head and no base branch", PR_HEAD, ""],
      ["an abbreviated head", SHORT_HEAD, "main"],
    ])(
      "a pr-sync naming %s whose pull request read fails stops with the read's error and reads no diff",
      async (_, head, base) => {
        vi.mocked(forgePrDiff).mockClear();
        vi.mocked(forgePrView).mockRejectedValue(new Error("forge offline"));
        triggerAutomations(syncEvent("/r-sync-fails", head, base));
        expect(await failure()).toContain("forge offline");
        expect(forgePrDiff).not.toHaveBeenCalled();
        expect(forgePrDiffAt).not.toHaveBeenCalled();
        expect(forgePrComment).not.toHaveBeenCalled();
        expect(saveReview).not.toHaveBeenCalled();
      },
    );
  });

  it("an automated review of a local pull request whose event names its head diffs that commit", async () => {
    vi.mocked(gitBranchDiff).mockClear();
    triggerAutomations({
      ...openEvent("/r-open-local-head", { type: "local", id: "lp-1" }),
      headSha: LOCAL_HEAD,
    } as AutomationEvent);
    await settled();
    expect(gitBranchDiff).toHaveBeenCalledWith(
      "/r-open-local-head",
      "main",
      `${LOCAL_HEAD}^{commit}`,
      200_000,
    );
    expect(gitReviewWorktree).toHaveBeenCalledWith(
      "/r-open-local-head",
      LOCAL_HEAD,
      { kind: "codex", binPath: null },
    );
  });

  it("an automated review of a local pull request whose head can't be read diffs both branch names", async () => {
    vi.mocked(gitBranchDiff).mockClear();
    vi.mocked(gitBranchTips).mockRejectedValue(new Error("git failed"));
    triggerAutomations(
      openEvent("/r-open-local-unread", { type: "local", id: "lp-1" }),
    );
    await vi.waitFor(() => expect(gitBranchDiff).toHaveBeenCalled());
    expect(gitBranchDiff).toHaveBeenCalledWith(
      "/r-open-local-unread",
      "main",
      "lp-head",
      200_000,
    );
    expect(await failure()).toBeTruthy();
  });

  it("an automated review of a local pull request with no head reads it from the branch tip", async () => {
    vi.mocked(gitBranchDiff).mockClear();
    triggerAutomations(
      openEvent("/r-open-local", { type: "local", id: "lp-1" }),
    );
    await settled();
    expect(gitBranchDiff).toHaveBeenCalledWith(
      "/r-open-local",
      "main",
      `${LOCAL_HEAD}^{commit}`,
      200_000,
    );
    expect(gitReviewWorktree).toHaveBeenCalledWith(
      "/r-open-local",
      LOCAL_HEAD,
      { kind: "codex", binPath: null },
    );
    expect(h.localBodies).toHaveLength(1);
  });

  describe("stopped during a read, or emptied by the filter", () => {
    const DIFF = "diff --git a/f b/f\n+x\n";
    const FILES = [{ path: "f", added: 1, deleted: 0, isBinary: false }];
    const CUT_TAIL =
      "the diff reached the size limit for what a review reads, and the part within that limit has no reviewable changes";
    /** A filter answer with nothing left and every hidden file a pattern match. */
    const allHidden = {
      text: "",
      files: [],
      excludedFiles: 1,
      unreadableFiles: 0,
      unkeyableSections: 0,
    };

    /** The dock key of the one automated run still running. */
    function liveAutoKey(): string {
      const tasks = renderHook(() => useReviewTasks()).result.current;
      const key = tasks.find(
        (t) => t.key.startsWith("auto:") && t.phase === "running",
      )?.key;
      if (!key) throw new Error("no automated run is running");
      return key;
    }

    /** Waits until the run toasted `AI review cancelled.` and recorded it. */
    async function cancelled() {
      await vi.waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          "AI review cancelled.",
          expect.anything(),
        ),
      );
      await historyRecords("cancelled");
      expect(toast.error).not.toHaveBeenCalled();
    }

    /** Waits until the run was skipped with `tail`, and returns the history
     *  outcome it recorded. */
    async function skippedWith(tail: string) {
      await vi.waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(`AI review skipped — ${tail}.`),
      );
      await historyRecords("empty-diff");
      expect(forgePrComment).not.toHaveBeenCalled();
      expect(saveReview).not.toHaveBeenCalled();
      expect(h.localBodies).toEqual([]);
      expect(toast.error).not.toHaveBeenCalled();
      return vi
        .mocked(updateAutomationActivity)
        .mock.calls.at(-1)?.[2]
        .find((o) => o.action === "general");
    }

    /** A pr-open event for the local pull request, naming its head. */
    const localAtHead = (repoPath: string) =>
      ({
        ...openEvent(repoPath, { type: "local", id: "lp-1" }),
        headSha: LOCAL_HEAD,
      }) as AutomationEvent;

    it("a local pull request cancelled during its tip read never reads its diff", async () => {
      vi.mocked(gitBranchDiff).mockClear();
      let answer: (tips: Record<string, string>) => void = () => undefined;
      vi.mocked(gitBranchTips).mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      triggerAutomations(
        openEvent("/r-local-tips-cancel", { type: "local", id: "lp-1" }),
      );
      await vi.waitFor(() => expect(gitBranchTips).toHaveBeenCalledTimes(1));
      try {
        cancelReview(await vi.waitFor(liveAutoKey));
        // Settled while the tip read is still unanswered.
        await cancelled();
      } finally {
        answer({ "lp-head": LOCAL_HEAD });
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(gitBranchDiff).not.toHaveBeenCalled();
      expect(runAgentReview).not.toHaveBeenCalled();
    });

    it("a review cancelled during its filter read settles as cancelled", async () => {
      let answer: (value: typeof allHidden) => void = () => undefined;
      vi.mocked(filterDiffByAiIgnore).mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      triggerAutomations(localAtHead("/r-filter-cancel"));
      await vi.waitFor(() => expect(filterDiffByAiIgnore).toHaveBeenCalled());
      try {
        cancelReview(await vi.waitFor(liveAutoKey));
        await cancelled();
        expect(runAgentReview).not.toHaveBeenCalled();
      } finally {
        answer(allHidden);
      }
    });

    /** A commit event on `repoPath`. */
    const commitAt = (repoPath: string) =>
      ({
        kind: "commit",
        repoPath,
        hash: "abcdef1234567",
        title: "t",
        branch: "main",
      }) as AutomationEvent;

    /** A read the test answers itself, and its answer function. */
    function held<T>() {
      let answer: (value: T) => void = () => undefined;
      const read = () =>
        new Promise<T>((resolve) => {
          answer = resolve;
        });
      return { read, answer: (value: T) => answer(value) };
    }

    const commitDiff = {
      text: DIFF,
      truncated: false,
      files: FILES,
      excludedFiles: 0,
      unreadableFiles: 0,
    };

    it("a commit review cancelled during its diff read settles as cancelled", async () => {
      const diff = held<typeof commitDiff>();
      vi.mocked(gitCommitDiff).mockImplementation(diff.read);
      triggerAutomations(commitAt("/r-commit-diff-cancel"));
      await vi.waitFor(() => expect(gitCommitDiff).toHaveBeenCalled());
      try {
        cancelReview(await vi.waitFor(liveAutoKey));
        await cancelled();
      } finally {
        diff.answer(commitDiff);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(filterDiffByAiIgnore).not.toHaveBeenCalled();
      expect(runCliStream).not.toHaveBeenCalled();
    });

    it("a commit review cancelled during its settings read settles as cancelled", async () => {
      const settings = held<Awaited<ReturnType<typeof h.loadSettings>>>();
      const pass = h.loadSettings.getMockImplementation();
      // The pass reads the settings before any action; the review's own read
      // is the one made beside the diff read.
      h.loadSettings.mockImplementation(() =>
        vi.mocked(gitCommitDiff).mock.calls.length > 0
          ? settings.read()
          : pass?.(),
      );
      triggerAutomations(commitAt("/r-settings-cancel"));
      await vi.waitFor(() => expect(h.loadSettings).toHaveBeenCalledTimes(2));
      try {
        cancelReview(await vi.waitFor(liveAutoKey));
        await cancelled();
      } finally {
        settings.answer(await pass?.());
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(h.aiExcludePatterns).not.toHaveBeenCalled();
      expect(runCliStream).not.toHaveBeenCalled();
    });

    it("a commit review cancelled during its ignore-pattern read settles as cancelled", async () => {
      const patterns = held<string[]>();
      h.aiExcludePatterns.mockImplementation(patterns.read);
      triggerAutomations(commitAt("/r-patterns-cancel"));
      await vi.waitFor(() => expect(h.aiExcludePatterns).toHaveBeenCalled());
      try {
        cancelReview(await vi.waitFor(liveAutoKey));
        await cancelled();
      } finally {
        patterns.answer([]);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(filterDiffByAiIgnore).not.toHaveBeenCalled();
      expect(runCliStream).not.toHaveBeenCalled();
    });

    it("a later action cancelled while it waits on the pass's shared diff read settles as cancelled at once", async () => {
      const config = (await loadAutomations()) as unknown as {
        lifecycles: Record<string, { actions: Record<string, unknown> }>;
      };
      const actions = config.lifecycles.commit.actions;
      actions.security = { enabled: true };
      const diff = held<typeof commitDiff>();
      vi.mocked(gitCommitDiff).mockImplementation(diff.read);
      // The first action's own settings read fails, so it ends while the
      // shared diff read it started is still unanswered.
      const pass = h.loadSettings.getMockImplementation();
      h.loadSettings
        .mockImplementationOnce(() => pass?.())
        .mockImplementationOnce(async () => {
          throw new Error("settings unreadable");
        });
      try {
        triggerAutomations(commitAt("/r-shared-read-cancel"));
        await vi.waitFor(() => expect(h.loadSettings).toHaveBeenCalledTimes(3));
        expect(gitCommitDiff).toHaveBeenCalledTimes(1);
        cancelReview(await vi.waitFor(liveAutoKey));
        await vi.waitFor(() =>
          expect(toast.info).toHaveBeenCalledWith(
            "AI security audit cancelled.",
            expect.anything(),
          ),
        );
      } finally {
        delete actions.security;
        diff.answer(commitDiff);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(gitCommitDiff).toHaveBeenCalledTimes(1);
      expect(runCliStream).not.toHaveBeenCalled();
    });

    it("a cut local diff the filter empties is skipped for the read limit", async () => {
      vi.mocked(gitBranchDiff).mockResolvedValueOnce({
        text: DIFF,
        truncated: true,
        files: FILES,
        excludedFiles: 0,
        unreadableFiles: 0,
      });
      vi.mocked(filterDiffByAiIgnore).mockResolvedValue(allHidden);
      triggerAutomations(localAtHead("/r-cut-local"));
      expect((await skippedWith(CUT_TAIL))?.detail).toBe(
        `Skipped — ${CUT_TAIL}`,
      );
    });

    it("a forge diff at the read limit the filter empties is skipped for the read limit", async () => {
      const SHORT = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n";
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: SHORT + "x".repeat(FORGE_DIFF_READ_LIMIT_BYTES - SHORT.length),
        headProof: "proven",
      });
      vi.mocked(filterDiffByAiIgnore).mockResolvedValue(allHidden);
      runRemote("/r-cut-forge");
      expect((await skippedWith(CUT_TAIL))?.detail).toBe(
        `Skipped — ${CUT_TAIL}`,
      );
    });

    it("a cut commit diff the filter empties is skipped for the read limit", async () => {
      vi.mocked(gitCommitDiff).mockResolvedValueOnce({
        text: DIFF,
        truncated: true,
        files: FILES,
        excludedFiles: 0,
        unreadableFiles: 0,
      });
      vi.mocked(filterDiffByAiIgnore).mockResolvedValue(allHidden);
      triggerAutomations({
        kind: "commit",
        repoPath: "/r-cut-commit",
        hash: "abcdef1234567",
        title: "t",
        branch: "main",
      });
      expect((await skippedWith(CUT_TAIL))?.detail).toBe(
        `Skipped — ${CUT_TAIL}`,
      );
      expect(addResult).not.toHaveBeenCalled();
    });

    it("an uncut diff the patterns empty still says every file matched", async () => {
      vi.mocked(filterDiffByAiIgnore).mockResolvedValue(allHidden);
      triggerAutomations(localAtHead("/r-uncut-excluded"));
      expect(
        (
          await skippedWith(
            "every changed file matches your AI ignore patterns",
          )
        )?.detail,
      ).toBe("Skipped — every changed file matches your AI ignore patterns");
    });

    it("an empty read flagged cut is skipped for the read limit, never as no changes", async () => {
      vi.mocked(gitBranchDiff).mockResolvedValueOnce({
        text: "",
        truncated: true,
        files: [],
        excludedFiles: 0,
        unreadableFiles: 0,
      });
      triggerAutomations(localAtHead("/r-cut-raw-empty"));
      await skippedWith(CUT_TAIL);
      expect(String(vi.mocked(toast.info).mock.calls)).not.toContain(
        "no changes to review",
      );
    });
  });
});

describe("an automated review whose channel lost a warning", () => {
  it("a warning the channel lost still reaches the posted comment", async () => {
    const runCli = h.realRunCliStream;
    const runAgent = h.realRunAgentReview;
    if (!runCli || !runAgent)
      throw new Error("the real runs were not captured");
    vi.mocked(runCliStream).mockImplementation(runCli as typeof runCliStream);
    vi.mocked(runAgentReview).mockImplementation(
      runAgent as typeof runAgentReview,
    );
    // The channel delivers nothing; the command returns the terminal and the
    // notice it sent.
    h.agentReviewReply = {
      terminal: {
        kind: "done",
        text: "Looks good.",
        isError: false,
        costUsd: null,
      },
      notices: [FIRST],
    };
    vi.useFakeTimers();
    try {
      runRemote("/r-lost-warning");
      await vi.waitFor(() => expect(h.commands).toContain("agent_review"));
      await vi.advanceTimersByTimeAsync(CHANNEL_TERMINAL_WAIT_MS);
      await settled();
      await vi.waitFor(() => expect(saveReview).toHaveBeenCalled());
    } finally {
      vi.useRealTimers();
      h.agentReviewReply = null;
    }
    const lines = remoteBody()
      .split("\n")
      .filter((l) => l.includes(REVIEWER_WARNINGS_LEAD));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(FIRST);
    expect(toast.warning).toHaveBeenCalledWith(
      "AI review posted on #12 with warnings",
    );
    expect(savedRecord().notices).toEqual([FIRST]);
  });
});

describe("the arguments a review's commands are sent", () => {
  beforeEach(() => {
    h.answersWorktree = true;
  });
  afterEach(() => {
    h.answersWorktree = false;
  });

  /** The arguments of the last command, as they cross to the backend. */
  const sent = () => JSON.parse(JSON.stringify(h.commandArgs.at(-1)));

  it("the worktree command names the agent and the user's path to it", async () => {
    const { gitReviewWorktree: real } =
      await vi.importActual<typeof import("@/lib/git/api")>("@/lib/git/api");
    await real("/r", PR_HEAD, { kind: "opencode", binPath: "/bin/oc" });
    expect(sent()).toEqual({
      repoPath: "/r",
      sha: PR_HEAD,
      kind: "opencode",
      binPath: "/bin/oc",
    });
  });

  it.each([
    [true, true],
    [undefined, false],
  ])("a run whose atCommit is %s sends %s", async (atCommit, wire) => {
    const run = h.realRunAgentReview as unknown as typeof runAgentReview;
    await run({
      kind: "codex",
      binPath: null,
      model: "",
      effort: "",
      systemPrompt: "s",
      userPrompt: "p",
      repoPath: "/r",
      atCommit,
      repoAware: false,
      reviewId: "id",
      onEvent: () => undefined,
    });
    expect(h.commands).toEqual(["agent_review"]);
    expect(sent().atCommit).toBe(wire);
  });
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
  expect(h.strays).toEqual([]);
});
