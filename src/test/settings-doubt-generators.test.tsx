// No generator reads its context or opens a request on settings that may not be the user's.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useGenerateCommitMessage } from "@/features/commit/useGenerateCommitMessage";
import { useAiStream } from "@/features/conversations/useAiStream";
import { useGenerateSquashMessage } from "@/features/history/RewriteDialogs";
import { useGenerateIssueDraft } from "@/features/issues/useGenerateIssueDraft";
import { useGeneratePrDescription } from "@/features/pulls/useGeneratePrDescription";
import { useGenerateRepoDescription } from "@/features/repo-settings/useGenerateRepoDescription";
import { useGenerateBranchName } from "@/features/repository/useGenerateBranchName";
import { useAnalyzeScript } from "@/features/scripts/useAnalyzeScript";
import { useGenerateScript } from "@/features/scripts/useGenerateScript";
import { useGenerateReleaseNotes } from "@/features/tags/useGenerateReleaseNotes";
import { createAiClient } from "@/lib/ai/client";
import { distillOwnComments } from "@/lib/ai/own-distill";
import { loadSettings } from "@/lib/settings/api";
import { useUiStore } from "@/lib/stores/ui";
import { DOUBTS, sentence, settingsIn } from "./fixtures/settings-doubt";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<object>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (original) => ({
  ...(await original<object>()),
  createAiClient: vi.fn(async () => {
    throw new Error("a request opened");
  }),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
  }),
}));

const REPO = "C:/repos/shop";
const never = vi.fn();
const inputs = async () => ({ availableLabels: [] });

interface Generator {
  generating: boolean;
  go: () => Promise<unknown>;
}
/** Each one as its button starts it. */
const GENERATORS: Record<string, () => Generator> = {
  "commit message": () => {
    const { generate, generating } = useGenerateCommitMessage(REPO);
    return { generating, go: generate };
  },
  "branch name": () => {
    const { generate, generating } = useGenerateBranchName(REPO);
    const opts = {
      entries: [],
      useWorkingTree: true,
      committedRev: null,
      subjectsDescribeTree: false,
      onName: never,
    };
    return { generating, go: () => generate(opts) };
  },
  "pull request description": () => {
    const { generate, generating } = useGeneratePrDescription(REPO);
    return {
      generating,
      go: () => generate("main", "topic", [], never, inputs),
    };
  },
  "an existing pull request's description": () => {
    const { generateFromDiff, generating } = useGeneratePrDescription(REPO);
    return {
      generating,
      go: () =>
        generateFromDiff(
          async () => {
            unmockedCommands.push("the pull request's diff");
            throw new Error("no diff");
          },
          "main",
          "topic",
          [],
          never,
          inputs,
        ),
    };
  },
  "issue draft": () => {
    const { generate, generating } = useGenerateIssueDraft(REPO);
    const opts = { notes: "n", repoName: "shop", onResult: never };
    return { generating, go: () => generate(opts) };
  },
  "repository description": () => {
    const { generate, generating } = useGenerateRepoDescription(REPO);
    const opts = { repoName: "shop", onResult: never };
    return { generating, go: () => generate(opts) };
  },
  "release notes": () => {
    const { generate, generating } = useGenerateReleaseNotes(REPO);
    const range = { target: "main", previousTag: "v1", isGitHub: false };
    const opts = {
      tag: "v2",
      repoName: "shop",
      inputs: async () => range,
      onResult: never,
    };
    return { generating, go: () => generate(opts) };
  },
  script: () => {
    const { generate, generating } = useGenerateScript(REPO);
    const opts = {
      description: "build it",
      interpreter: "bash" as const,
      onBody: never,
    };
    return { generating, go: () => generate(opts) };
  },
  "task analysis": () => {
    const { analyze, analyzing } = useAnalyzeScript(REPO);
    const opts = {
      interpreter: "bash" as const,
      path: "a.sh",
      onResult: never,
    };
    return { generating: analyzing, go: () => analyze(opts) };
  },
  "squash message": () => {
    const { generate, generating } = useGenerateSquashMessage(REPO, never);
    return { generating, go: () => generate("a".repeat(40), "b".repeat(40)) };
  },
};

function start(useGenerator: () => Generator) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(useGenerator, { wrapper }).result;
}

beforeEach(() => {
  vi.clearAllMocks();
  unmockedCommands.length = 0;
  useUiStore.setState({ repoPath: REPO });
});

describe.each(DOUBTS)("with %s settings", (doubt) => {
  beforeEach(() =>
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt)),
  );

  it.each(Object.keys(GENERATORS))("the %s is refused", async (name) => {
    const at = start(GENERATORS[name]);
    await act(async () => void (await at.current.go()));
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      [sentence(doubt), expect.anything()],
    ]);
    expect(at.current.generating).toBe(false);
    expect(createAiClient).not.toHaveBeenCalled();
    expect(never).not.toHaveBeenCalled();
    // Nothing of its context was read either.
    expect(unmockedCommands).toEqual([]);
  });

  it("a run never builds its request, and answers null", async () => {
    const { result } = renderHook(() => useAiStream(REPO));
    const buildRequest = vi.fn();
    const answer = await act(() => result.current.run(buildRequest));
    expect(answer).toBeNull();
    expect(buildRequest).not.toHaveBeenCalled();
  });

  it("the distiller rejects before it names a model", async () => {
    const onModel = vi.fn();
    await expect(
      distillOwnComments({ blocks: ["- a"], repoPath: REPO, onModel }),
    ).rejects.toThrow(sentence(doubt));
    expect(onModel).not.toHaveBeenCalled();
    expect(createAiClient).not.toHaveBeenCalled();
  });
});

it.each(Object.keys(GENERATORS))(
  "with the user's settings the %s reads its context",
  async (name) => {
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(null));
    const at = start(GENERATORS[name]);
    await act(async () => void (await at.current.go()));
    expect(unmockedCommands).not.toEqual([]);
  },
);
