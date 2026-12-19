import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentReviewArgs, runAgentReview } from "@/lib/ai/agent";
import { invoke } from "@/lib/tauri/invoke";

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: (message: unknown) => void = () => undefined;
  },
}));
vi.mock("@/lib/tauri/invoke", () => ({ invoke: vi.fn() }));

const ARGS: AgentReviewArgs = {
  kind: "antigravity",
  binPath: null,
  model: "",
  effort: "",
  systemPrompt: "system",
  userPrompt: "user",
  repoPath: "C:/repo",
  repoAware: true,
  reviewId: "review-1",
  onEvent: () => undefined,
};

/** The arguments the adapter handed the one backend call it made. */
function sentArgs(): Record<string, unknown> {
  expect(invoke).toHaveBeenCalledTimes(1);
  const [cmd, args] = vi.mocked(invoke).mock.calls[0] ?? [];
  expect(cmd).toBe("agent_review");
  return args as Record<string, unknown>;
}

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  // A cancelled run's null return settles the adapter at once.
  vi.mocked(invoke).mockResolvedValue(null);
});

describe("runAgentReview forwards whole-answer mode to the backend", () => {
  it("sends true when the caller asks for the whole answer", async () => {
    await runAgentReview({ ...ARGS, wholeAnswer: true });
    expect(sentArgs()).toMatchObject({
      kind: "antigravity",
      wholeAnswer: true,
    });
  });

  it("sends false when the caller asks for nothing", async () => {
    await runAgentReview(ARGS);
    expect(sentArgs().wholeAnswer).toBe(false);
  });

  it("sends false when the caller turns it off", async () => {
    await runAgentReview({ ...ARGS, wholeAnswer: false });
    expect(sentArgs().wholeAnswer).toBe(false);
  });
});
