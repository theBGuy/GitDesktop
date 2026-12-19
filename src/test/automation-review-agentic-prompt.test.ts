import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiSettings } from "@/lib/ai/types";
import { useAutomationResults } from "@/lib/automations/results";
import { triggerAutomations } from "@/lib/automations/runner";

// An automated review over a CLI provider, with a diff the read truncated: the
// prompt's truncation note must describe what the agentic run can actually do.
const run = vi.hoisted(() => ({ ai: {} as AiSettings }));

vi.mock("@/lib/ai/stream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/stream")>()),
  runCliStream: vi.fn(async (args: { setText: (t: string) => void }) => {
    args.setText("Looks good.");
  }),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/git/api", () => ({
  getSecret: async () => "test-key",
  gitCommitDiff: async () => ({
    text: "diff --git a/f b/f\n+x\n",
    truncated: true,
    files: [{ path: "f", added: 1, deleted: 0, isBinary: false }],
  }),
  forgeStatus: async () => {
    throw new Error("no forge");
  },
  forgePrExternalReviews: async () => [],
  readRepoInstructions: async () => null,
}));
vi.mock("@/lib/settings/api", () => ({
  loadSettings: async () => ({
    hideAi: false,
    reviewAi: run.ai,
    aiIgnorePatterns: [],
    globalInstructions: "",
  }),
  effectiveReviewAi: () => run.ai,
}));
vi.mock("@/lib/automations/store", () => ({
  loadAutomations: async () => ({
    schemaVersion: 2,
    lifecycles: { commit: { actions: { general: { enabled: true } } } },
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
  saveReview: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
}));

const { runCliStream } = await import("@/lib/ai/stream");

const FILE_ONLY_COVERAGE =
  "report partial coverage for files you could not read (for example deleted ones)";
const ON_DISK =
  "Read the omitted or clipped files directly in your working directory";
const CLOSE_GAP = "recover what is missing with these tools first";
const ABSOLUTE_PATH =
  "Read the full contents of the changed files by absolute path from the repository named at the top of this prompt";
const PLAIN = "Review what is shown and note that coverage is partial.";
// The runner's review never gets the app's own MCP tools, so neither text may name one.
const SELF_MCP_TOOL = "pull_request_diff";

/** Asserts the captured run's prompt and system text name no app MCP tool. */
function expectNoSelfMcpTool() {
  const call = vi.mocked(runCliStream).mock.calls[0]?.[0];
  expect(call?.prompt).not.toContain(SELF_MCP_TOOL);
  expect(call?.system).not.toContain(SELF_MCP_TOOL);
}

/** Runs the commit lifecycle's review once and returns the CLI run's prompt. */
async function reviewPrompt(ai: Partial<AiSettings>): Promise<string> {
  run.ai = { model: "", ...ai } as AiSettings;
  triggerAutomations({
    kind: "commit",
    repoPath: "/r",
    hash: "abcdef1234567",
    title: "t",
    branch: "main",
  });
  await vi.waitFor(() => {
    const done =
      vi.mocked(toast.error).mock.calls.length +
      vi.mocked(toast.success).mock.calls.length;
    expect(done).toBeGreaterThan(0);
  });
  expect(runCliStream).toHaveBeenCalledTimes(1);
  return vi.mocked(runCliStream).mock.calls[0]?.[0].prompt ?? "";
}

beforeEach(() => {
  vi.mocked(runCliStream).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  useAutomationResults.setState({ add: vi.fn(async () => undefined) });
});

describe("an automated agentic review's truncation note", () => {
  it("an Antigravity review reads the changed files by path", async () => {
    const prompt = await reviewPrompt({
      provider: "antigravity-cli",
      cliRepoAware: true,
    });
    expect(prompt).toContain(FILE_ONLY_COVERAGE);
    expect(prompt).toContain(ABSOLUTE_PATH);
    expect(prompt).not.toContain(ON_DISK);
    expect(prompt).not.toContain(PLAIN);
    expectNoSelfMcpTool();
  });

  it("a Claude review reads the files in its working directory and reports what it could not read", async () => {
    const prompt = await reviewPrompt({
      provider: "claude-cli",
      cliRepoAware: true,
    });
    expect(prompt).toContain(ON_DISK);
    expect(prompt).toContain(FILE_ONLY_COVERAGE);
    expect(prompt).not.toContain(ABSOLUTE_PATH);
    expect(prompt).not.toContain(CLOSE_GAP);
    expect(prompt).not.toContain(PLAIN);
    expectNoSelfMcpTool();
  });

  it("a review with agentic off keeps the plain partial-coverage note", async () => {
    const prompt = await reviewPrompt({
      provider: "antigravity-cli",
      cliRepoAware: false,
    });
    expect(prompt).toContain(PLAIN);
    expect(prompt).not.toContain(FILE_ONLY_COVERAGE);
    expect(prompt).not.toContain(ON_DISK);
  });
});
