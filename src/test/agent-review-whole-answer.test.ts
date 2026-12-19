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
  // A cancelled run's null terminal settles the adapter at once.
  vi.mocked(invoke).mockResolvedValue({ terminal: null, notices: [] });
});

describe("runAgentReview reads the command's reply", () => {
  it("a reply with no terminal reads as a run that returned none", async () => {
    for (const reply of [undefined, "done", { notices: [] }]) {
      vi.mocked(invoke).mockReset();
      vi.mocked(invoke).mockResolvedValue(reply);
      const onEvent = vi.fn();
      await expect(runAgentReview({ ...ARGS, onEvent })).resolves.toBeNull();
      expect(onEvent).not.toHaveBeenCalled();
    }
  });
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
